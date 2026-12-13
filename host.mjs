import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PACKAGE_SPEC_RE,
  RUNS_DIR,
  atomicWriteJson,
  buildColabArgs,
  buildEnvFlags,
  extractColabUrl,
  findColabBinary,
  isPidAlive,
  listTrackedRuns,
  makeRunId,
  parseLsOutput,
  parseSessionsOutput,
  parseStatusOutput,
  parseUsage,
  readLocalColabSessionsFile,
  readTrackedRun,
  resolveAuthMode,
  resolveProjectPath,
  runColabCommand,
  sanitizeRemotePath,
  validateAccelerator,
  validateSessionName,
} from './colab-cli.mjs';
import {
  buildOfficialViewNode,
  openOfficialViewInStudio,
  readWorkspaceContext,
  registerArtifactInRho,
} from './rho-bridge.mjs';

const RUNNER_PATH = fileURLToPath(new URL('./runner.mjs', import.meta.url));

const AUTH_SETUP_STEPS = [
  'Install google-colab-cli: uv tool install google-colab-cli  (or pip install google-colab-cli)',
  'Interactive OAuth2 (browser): run `colab sessions` once in your local terminal and paste the Google authorization code.',
  'Headless / Agent ADC: run `gcloud auth application-default login --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory` and use auth: "adc" (or "auto").',
];

function isCheckMode(context) {
  return Boolean(context?.check || String(context?.invocationId ?? '').startsWith('rho-plugin-check:'));
}

async function requireReadyCli(requestedAuth, cwd) {
  const binary = await findColabBinary();
  if (!binary) {
    throw new Error('google-colab-cli (`colab`) was not found in PATH or ~/.local/bin. Install it with `uv tool install google-colab-cli`.');
  }
  const auth = await resolveAuthMode(binary, requestedAuth ?? 'auto', cwd);
  if (!auth.resolved) {
    throw new Error('Google Colab CLI is not authenticated. Run `colab sessions` in your terminal for OAuth2 or configure gcloud ADC with the colaboratory scope.');
  }
  return { binary, authMode: auth.resolved, auth };
}

async function launchDetachedRun({ projectRoot, binary, args, stdinText, watchOutputs, meta, waitMs = 10000 }) {
  const runId = meta.runId;
  const runDir = path.join(projectRoot, RUNS_DIR, runId);
  await fs.mkdir(runDir, { recursive: true });

  let stdinFile = null;
  if (stdinText !== undefined) {
    stdinFile = path.join(runDir, 'stdin.py');
    await fs.writeFile(stdinFile, stdinText, 'utf8');
  }

  const startedAt = new Date().toISOString();
  const specPath = path.join(runDir, 'spec.json');
  await atomicWriteJson(specPath, {
    runDir,
    projectRoot,
    binary,
    args,
    stdinFile,
    watchOutputs: watchOutputs ?? [],
    meta: { ...meta, startedAt },
  });

  const child = spawn(process.execPath, [RUNNER_PATH, specPath], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  const manifestPath = path.join(runDir, 'run.json');
  try {
    await fs.writeFile(manifestPath, JSON.stringify({
      ...meta,
      pid: child.pid ?? null,
      status: 'running',
      startedAt,
      endedAt: null,
      exitCode: null,
      signal: null,
      truncated: false,
      artifacts: [],
      registeredResources: [],
    }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  const capWait = Math.max(0, Math.min(Number(waitMs ?? 10000), 18000));
  const deadline = Date.now() + capWait;
  let latest = await readTrackedRun(projectRoot, runId, 0, 32768);
  while (Date.now() < deadline && latest.run.status === 'running') {
    await new Promise((r) => setTimeout(r, 150));
    latest = await readTrackedRun(projectRoot, runId, 0, 32768);
  }
  return latest;
}

async function checkDirtyBuffer(context, relativePath, allowUnsaved) {
  try {
    const doc = await context.call('document.open', { path: relativePath });
    if (doc?.dirty && !allowUnsaved) {
      throw new Error(`"${relativePath}" has unsaved edits in Rho (buffer version ${doc.version}). Save it in Rho Editor first, or re-submit with allowUnsaved: true to run the current disk copy.`);
    }
    return { checked: true, dirty: Boolean(doc?.dirty), version: doc?.version ?? null, documentId: doc?.id ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('has unsaved edits in Rho')) throw error;
    return { checked: false, reason: message };
  }
}

async function resolveSelectionEnv(context, selectionChannel) {
  if (!selectionChannel) return { env: {}, selection: null };
  const scope = selectionChannel === 'caller'
    ? { kind: 'caller' }
    : { kind: 'shared', id: selectionChannel };
  try {
    const res = await context.call('interaction.selection.read', { scope });
    const entities = res?.selection?.entities;
    const resource = res?.selection?.resource;
    if (Array.isArray(entities) && entities.length > 0) {
      const env = {
        RHO_SELECTED_ENTITIES: entities.slice(0, 128).join(','),
      };
      if (resource?.id && resource?.version) {
        env.RHO_SELECTED_RESOURCE = `${resource.id}@${resource.version}`;
      }
      return {
        env,
        selection: { scope: selectionChannel, resource: resource ?? null, count: entities.length, entities: entities.slice(0, 32) },
      };
    }
    return { env: {}, selection: { scope: selectionChannel, count: 0, entities: [] } };
  } catch (error) {
    return { env: {}, selection: { scope: selectionChannel, error: error instanceof Error ? error.message : String(error) } };
  }
}

async function autoRegisterRunArtifacts(context, projectRoot, latest, options = {}) {
  if (latest.run.status !== 'completed' || !Array.isArray(latest.run.artifacts) || !latest.run.artifacts.length) {
    return [];
  }
  const registered = [];
  for (const art of latest.run.artifacts) {
    if (!/\.(png|jpg|jpeg|svg|pdf|csv|json)$/i.test(art.path)) continue;
    try {
      const reg = await registerArtifactInRho(context, projectRoot, art.path, options);
      registered.push(reg);
    } catch {
      // Non-tabular JSON or unsupported artifact stays an ordinary project file
    }
  }
  if (registered.length) {
    latest.run.registeredResources = registered.map((r) => ({
      id: r.resource.id,
      version: r.resource.version,
      kind: r.resource.kind,
      path: r.resource.path,
      numericColumns: r.numericColumns,
      rowCount: r.rowCount,
    }));
    const manifestFull = path.join(projectRoot, latest.manifestPath);
    await atomicWriteJson(manifestFull, latest.run).catch(() => {});
  }
  return registered;
}

export async function run(operation, input = {}, context = {}) {
  const projectRoot = context.projectRoot || process.cwd();
  const check = isCheckMode(context);

  if (operation === 'doctor') {
    if (check) return { checked: true, operation, auth: input.auth ?? 'auto' };
    const binary = await findColabBinary();
    const localSessions = await readLocalColabSessionsFile();
    const runs = await listTrackedRuns(projectRoot, 10);
    if (!binary) {
      return {
        installed: false,
        binary: null,
        version: null,
        authenticated: false,
        auth: null,
        usage: null,
        localSessions,
        recentRuns: runs.length,
        setupSteps: AUTH_SETUP_STEPS,
      };
    }
    const ver = await runColabCommand(binary, ['version'], { cwd: projectRoot, timeoutMs: 8000 });
    const version = (ver.stdout.match(/Version:\s*(\S+)/i)?.[1] ?? ver.stdout.trim()) || null;
    const auth = await resolveAuthMode(binary, input.auth ?? 'auto', projectRoot);
    let usage = null;
    if (auth.resolved) {
      const usageRes = await runColabCommand(binary, buildColabArgs(auth.resolved, ['usage']), { cwd: projectRoot, timeoutMs: 10000 });
      if (usageRes.code === 0) usage = parseUsage(usageRes.stdout);
    }
    const activeProbe = auth.resolved ? auth.probes[auth.resolved] : null;
    return {
      installed: true,
      binary,
      version,
      authenticated: Boolean(auth.resolved),
      authMode: auth.resolved,
      identity: activeProbe?.info ?? null,
      authProbes: auth.probes,
      usage,
      localSessions,
      recentRuns: runs.length,
      setupSteps: auth.resolved ? [] : AUTH_SETUP_STEPS,
    };
  }

  if (operation === 'workspace-context') {
    const compositionId = input.compositionId || 'workspace';
    if (check) return { checked: true, operation, compositionId };
    return readWorkspaceContext(context, compositionId);
  }

  if (operation === 'sessions') {
    if (check) return { checked: true, operation, auth: input.auth ?? 'auto' };
    const localSessions = await readLocalColabSessionsFile();
    const runs = await listTrackedRuns(projectRoot, input.runLimit ?? 20);
    const binary = await findColabBinary();
    if (!binary) {
      return {
        installed: false,
        authenticated: false,
        authMode: null,
        sessions: [],
        localSessions,
        usage: null,
        runs,
        setupSteps: AUTH_SETUP_STEPS,
      };
    }
    const auth = await resolveAuthMode(binary, input.auth ?? 'auto', projectRoot);
    if (!auth.resolved) {
      return {
        installed: true,
        authenticated: false,
        authMode: null,
        authProbes: auth.probes,
        sessions: [],
        localSessions,
        usage: null,
        runs,
        setupSteps: AUTH_SETUP_STEPS,
      };
    }
    const tasks = [
      runColabCommand(binary, buildColabArgs(auth.resolved, ['sessions']), { cwd: projectRoot, timeoutMs: 14000 }),
    ];
    if (input.includeUsage !== false) {
      tasks.push(runColabCommand(binary, buildColabArgs(auth.resolved, ['usage']), { cwd: projectRoot, timeoutMs: 10000 }));
    }
    const [sessionsRes, usageRes] = await Promise.all(tasks);
    const parsed = parseSessionsOutput(`${sessionsRes.stdout}\n${sessionsRes.stderr}`);
    const refreshedLocal = await readLocalColabSessionsFile();
    const usage = usageRes && usageRes.code === 0 ? parseUsage(usageRes.stdout) : null;
    const identity = auth.probes[auth.resolved]?.info ?? null;
    return {
      installed: true,
      authenticated: true,
      authMode: auth.resolved,
      identity,
      sessions: parsed.sessions,
      sessionsRaw: parsed.raw,
      localSessions: refreshedLocal,
      usage,
      runs,
      error: sessionsRes.code === 0 ? null : (sessionsRes.stderr || sessionsRes.stdout || `sessions exited ${sessionsRes.code}`).trim(),
    };
  }

  if (operation === 'status') {
    const session = validateSessionName(input.session);
    const remotePath = input.remotePath ? sanitizeRemotePath(input.remotePath) : 'content';
    if (check) return { checked: true, operation, session, remotePath };
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const statusRes = await runColabCommand(binary, buildColabArgs(authMode, ['status', '-s', session]), { cwd: projectRoot, timeoutMs: 14000 });
    const parsedStatus = parseStatusOutput(`${statusRes.stdout}\n${statusRes.stderr}`);
    let webUrl = null;
    if (input.includeUrl !== false) {
      const urlRes = await runColabCommand(binary, buildColabArgs(authMode, ['url', '-s', session]), { cwd: projectRoot, timeoutMs: 10000 });
      if (urlRes.code === 0) webUrl = extractColabUrl(urlRes.stdout);
    }
    let files = null;
    if (input.includeFiles) {
      const lsRes = await runColabCommand(binary, buildColabArgs(authMode, ['ls', '-s', session, remotePath]), { cwd: projectRoot, timeoutMs: 12000 });
      files = lsRes.code === 0
        ? parseLsOutput(lsRes.stdout)
        : { entries: [], raw: '', error: (lsRes.stderr || lsRes.stdout).trim() };
    }
    return {
      session,
      authMode,
      ok: statusRes.code === 0,
      status: parsedStatus,
      webUrl,
      files,
      error: statusRes.code === 0 ? null : (statusRes.stderr || statusRes.stdout).trim(),
    };
  }

  if (operation === 'provision') {
    const session = validateSessionName(input.session);
    validateAccelerator(input.gpu, input.tpu);
    const subArgs = ['new', '-s', session];
    if (input.gpu) subArgs.push('--gpu', input.gpu);
    if (input.tpu) subArgs.push('--tpu', input.tpu);
    if (input.highMem) subArgs.push('--high-mem');
    if (check) return { checked: true, operation, session, args: subArgs };
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const runId = makeRunId('provision', context.invocationId || session);
    const result = await launchDetachedRun({
      projectRoot,
      binary,
      args: buildColabArgs(authMode, subArgs),
      meta: {
        runId,
        kind: 'provision',
        session,
        accelerator: input.gpu || input.tpu || 'CPU',
        highMem: Boolean(input.highMem),
        auth: authMode,
        invocationId: context.invocationId ?? null,
        commandSummary: `colab ${subArgs.join(' ')}`,
      },
      waitMs: input.waitMs ?? 12000,
    });
    return {
      ...result,
      authMode,
      note: result.run.status === 'running'
        ? 'Colab VM provisioning is still in progress. Observe with read-run using this runId; do not resubmit provision under a new changeId.'
        : undefined,
    };
  }

  if (operation === 'exec') {
    const session = validateSessionName(input.session);
    const userEnvFlags = buildEnvFlags(input.env);
    if (check) {
      return { checked: true, operation, session, hasFile: Boolean(input.file), hasCode: Boolean(input.code), envCount: userEnvFlags.length / 2 };
    }
    if ((!input.file && !input.code) || (input.file && input.code)) {
      throw new Error('Provide exactly one of `file` (project-relative .py/.ipynb) or `code` (inline Python).');
    }
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const selectionPayload = await resolveSelectionEnv(context, input.selectionChannel);
    const combinedEnv = { ...selectionPayload.env, ...(input.env ?? {}) };
    const envFlags = buildEnvFlags(combinedEnv);

    const runId = makeRunId('exec', context.invocationId || session);
    const subArgs = ['exec', '-s', session];
    const watchOutputs = [];
    let resolvedFile = null;
    let bufferCheck = null;
    let stdinText;

    if (input.file) {
      resolvedFile = await resolveProjectPath(projectRoot, input.file, { mustExist: true });
      bufferCheck = await checkDirtyBuffer(context, resolvedFile.relative, Boolean(input.allowUnsaved));
      subArgs.push('-f', resolvedFile.relative);
      if (resolvedFile.relative.endsWith('.ipynb')) {
        watchOutputs.push(resolvedFile.relative.replace(/\.ipynb$/, '_output.ipynb'));
      }
    } else {
      stdinText = String(input.code);
    }

    const captureImage = input.captureImage !== false;
    let outputImageRel = null;
    if (captureImage) {
      outputImageRel = path.posix.join(RUNS_DIR, runId, 'plot.png');
      subArgs.push('--output-image', outputImageRel);
      watchOutputs.push(outputImageRel);
    }
    const timeoutSec = input.timeoutSec ?? 120;
    subArgs.push('--timeout', String(timeoutSec));
    subArgs.push(...envFlags);

    const result = await launchDetachedRun({
      projectRoot,
      binary,
      args: buildColabArgs(authMode, subArgs),
      stdinText,
      watchOutputs,
      meta: {
        runId,
        kind: 'exec',
        session,
        file: resolvedFile?.relative ?? null,
        inlinePreview: input.code ? String(input.code).slice(0, 160) : null,
        outputImage: outputImageRel,
        selectedEntities: selectionPayload.selection?.entities ?? [],
        timeoutSec,
        auth: authMode,
        invocationId: context.invocationId ?? null,
        commandSummary: `colab exec -s ${session} ${resolvedFile ? `-f ${resolvedFile.relative}` : '<stdin>'}`,
      },
      waitMs: input.waitMs ?? 10000,
    });

    const registeredResources = input.autoRegister !== false
      ? await autoRegisterRunArtifacts(context, projectRoot, result)
      : [];

    return {
      ...result,
      authMode,
      bufferCheck,
      selection: selectionPayload.selection,
      registeredResources,
    };
  }

  if (operation === 'run-ephemeral') {
    validateAccelerator(input.gpu, input.tpu);
    if (input.session) validateSessionName(input.session);
    buildEnvFlags(input.env);
    if (check) {
      return { checked: true, operation, file: input.file, gpu: input.gpu ?? null, tpu: input.tpu ?? null };
    }
    const resolvedFile = await resolveProjectPath(projectRoot, input.file, { mustExist: true });
    const bufferCheck = await checkDirtyBuffer(context, resolvedFile.relative, Boolean(input.allowUnsaved));
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const selectionPayload = await resolveSelectionEnv(context, input.selectionChannel);
    const envFlags = buildEnvFlags({ ...selectionPayload.env, ...(input.env ?? {}) });

    const runId = makeRunId('run', context.invocationId || resolvedFile.relative);
    const subArgs = ['run'];
    if (input.session) subArgs.push('-s', input.session);
    if (input.gpu) subArgs.push('--gpu', input.gpu);
    if (input.tpu) subArgs.push('--tpu', input.tpu);
    if (input.highMem) subArgs.push('--high-mem');
    if (input.keep) subArgs.push('--keep');
    const timeoutSec = input.timeoutSec ?? 300;
    subArgs.push('--timeout', String(timeoutSec));
    subArgs.push(...envFlags);
    subArgs.push(resolvedFile.relative);
    if (Array.isArray(input.args) && input.args.length) subArgs.push(...input.args);

    const result = await launchDetachedRun({
      projectRoot,
      binary,
      args: buildColabArgs(authMode, subArgs),
      meta: {
        runId,
        kind: 'run-ephemeral',
        session: input.session ?? null,
        accelerator: input.gpu || input.tpu || 'CPU',
        keep: Boolean(input.keep),
        file: resolvedFile.relative,
        args: input.args ?? [],
        selectedEntities: selectionPayload.selection?.entities ?? [],
        timeoutSec,
        auth: authMode,
        invocationId: context.invocationId ?? null,
        commandSummary: `colab run ${resolvedFile.relative}`,
      },
      waitMs: input.waitMs ?? 5000,
    });
    return { ...result, authMode, bufferCheck, selection: selectionPayload.selection };
  }

  if (operation === 'read-run') {
    if (check) return { checked: true, operation, runId: input.runId };
    return readTrackedRun(projectRoot, input.runId, input.offset ?? 0, input.maxBytes ?? 32768);
  }

  if (operation === 'files') {
    const session = validateSessionName(input.session);
    const remotePath = input.remotePath ? sanitizeRemotePath(input.remotePath) : 'content';
    if (check) return { checked: true, operation, session, remotePath };
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const res = await runColabCommand(binary, buildColabArgs(authMode, ['ls', '-s', session, remotePath]), { cwd: projectRoot, timeoutMs: 14000 });
    const parsed = parseLsOutput(res.stdout);
    return {
      session,
      remotePath,
      authMode,
      ok: res.code === 0,
      entries: parsed.entries,
      raw: parsed.raw,
      error: res.code === 0 ? null : (res.stderr || res.stdout).trim(),
    };
  }

  if (operation === 'transfer') {
    const session = validateSessionName(input.session);
    const remotePath = sanitizeRemotePath(input.remotePath);
    if (check) {
      return { checked: true, operation, session, direction: input.direction, localPath: input.localPath, remotePath };
    }
    const isUpload = input.direction === 'upload';
    const resolvedLocal = await resolveProjectPath(projectRoot, input.localPath, { mustExist: isUpload });
    if (!isUpload) {
      await fs.mkdir(path.dirname(resolvedLocal.full), { recursive: true });
    }
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);
    const runId = makeRunId(input.direction, context.invocationId || session);
    const subArgs = isUpload
      ? ['upload', '-s', session, resolvedLocal.relative, remotePath]
      : ['download', '-s', session, remotePath, resolvedLocal.relative];
    const result = await launchDetachedRun({
      projectRoot,
      binary,
      args: buildColabArgs(authMode, subArgs),
      watchOutputs: isUpload ? [] : [resolvedLocal.relative],
      meta: {
        runId,
        kind: input.direction,
        session,
        localPath: resolvedLocal.relative,
        remotePath,
        auth: authMode,
        invocationId: context.invocationId ?? null,
        commandSummary: `colab ${subArgs.join(' ')}`,
      },
      waitMs: input.waitMs ?? 12000,
    });

    const registeredResources = !isUpload && input.autoRegister !== false
      ? await autoRegisterRunArtifacts(context, projectRoot, result, { keyColumn: input.keyColumn })
      : [];

    return { ...result, authMode, registeredResources };
  }

  if (operation === 'register-artifact') {
    if (check) return { checked: true, operation, path: input.path };
    return registerArtifactInRho(context, projectRoot, input.path, {
      keyColumn: input.keyColumn,
      namespace: input.namespace,
    });
  }

  if (operation === 'open-in-studio') {
    const target = input.target;
    const compositionId = input.compositionId || 'workspace';
    if (check) return { checked: true, operation, target, path: input.path ?? null, compositionId };

    if (target === 'editor') {
      if (!input.path) throw new Error('Opening rho.editor requires a project-relative `path`.');
      const resolved = await resolveProjectPath(projectRoot, input.path, { mustExist: true });
      const doc = await context.call('document.open', { path: resolved.relative });
      const built = buildOfficialViewNode({ target: 'editor', document: doc, title: input.title });
      const placed = await openOfficialViewInStudio(context, { compositionId, ...built });
      return { target, document: { id: doc.id, path: doc.path, version: doc.version, dirty: doc.dirty }, ...placed };
    }

    let resource = input.resource ? { ...input.resource, path: input.path || input.resource.id } : null;
    let numericColumns = [];
    if (!resource) {
      if (!input.path) throw new Error(`Opening rho.${target} requires either \`path\` or \`resource\`.`);
      const registered = await registerArtifactInRho(context, projectRoot, input.path);
      resource = registered.resource;
      numericColumns = registered.numericColumns;
    }

    let x = input.x;
    let y = input.y;
    if (target === 'scatter') {
      if ((!x || !y) && numericColumns.length >= 2) {
        x = x || numericColumns[0];
        y = y || numericColumns[1];
      }
      if (!x || !y) {
        throw new Error('Opening rho.scatter requires two numeric column names (`x` and `y`).');
      }
    }

    const built = buildOfficialViewNode({ target, resource, x, y, title: input.title });
    const placed = await openOfficialViewInStudio(context, { compositionId, ...built });
    return { target, resource, ...(target === 'scatter' ? { x, y } : {}), ...placed };
  }

  if (operation === 'session-control') {
    const action = input.action;
    if (check) return { checked: true, operation, action, session: input.session ?? null };
    const { binary, authMode } = await requireReadyCli(input.auth, projectRoot);

    if (action === 'stop') {
      const subArgs = ['stop'];
      if (input.all) subArgs.push('--all');
      else subArgs.push('-s', validateSessionName(input.session));
      const res = await runColabCommand(binary, buildColabArgs(authMode, subArgs), { cwd: projectRoot, timeoutMs: 18000 });
      return {
        action,
        session: input.all ? 'ALL' : input.session,
        authMode,
        ok: res.code === 0,
        output: `${res.stdout}\n${res.stderr}`.trim(),
      };
    }

    const session = validateSessionName(input.session);

    if (action === 'restart-kernel') {
      const res = await runColabCommand(binary, buildColabArgs(authMode, ['restart-kernel', '-s', session]), { cwd: projectRoot, timeoutMs: 18000 });
      return { action, session, authMode, ok: res.code === 0, output: `${res.stdout}\n${res.stderr}`.trim() };
    }

    if (action === 'install') {
      const pkgs = Array.isArray(input.packages) ? input.packages.map((p) => String(p).trim()).filter(Boolean) : [];
      if (!pkgs.length) throw new Error('Specify at least one package name in `packages`.');
      for (const pkg of pkgs) {
        if (!PACKAGE_SPEC_RE.test(pkg) || pkg.startsWith('-')) {
          throw new Error(`Invalid package specifier: "${pkg}".`);
        }
      }
      const runId = makeRunId('install', context.invocationId || session);
      const subArgs = ['install', '-s', session, ...pkgs];
      const result = await launchDetachedRun({
        projectRoot,
        binary,
        args: buildColabArgs(authMode, subArgs),
        meta: {
          runId,
          kind: 'install',
          session,
          packages: pkgs,
          auth: authMode,
          invocationId: context.invocationId ?? null,
          commandSummary: `colab install -s ${session} ${pkgs.join(' ')}`,
        },
        waitMs: input.waitMs ?? 12000,
      });
      return { ...result, authMode };
    }

    if (action === 'export-log') {
      const outPath = input.outputPath || path.posix.join(RUNS_DIR, 'exports', `${session}.ipynb`);
      if (!/\.(ipynb|md|txt|jsonl)$/i.test(outPath)) {
        throw new Error('outputPath must end with .ipynb, .md, .txt, or .jsonl.');
      }
      const resolvedOut = await resolveProjectPath(projectRoot, outPath, { mustExist: false });
      await fs.mkdir(path.dirname(resolvedOut.full), { recursive: true });
      const subArgs = ['log', '-s', session, '-o', resolvedOut.relative];
      if (input.lines) subArgs.push('-n', String(input.lines));
      const runId = makeRunId('export', context.invocationId || session);
      const result = await launchDetachedRun({
        projectRoot,
        binary,
        args: buildColabArgs(authMode, subArgs),
        watchOutputs: [resolvedOut.relative],
        meta: {
          runId,
          kind: 'export-log',
          session,
          outputPath: resolvedOut.relative,
          auth: authMode,
          invocationId: context.invocationId ?? null,
          commandSummary: `colab ${subArgs.join(' ')}`,
        },
        waitMs: input.waitMs ?? 12000,
      });
      return { ...result, authMode };
    }

    throw new Error(`Unsupported session-control action: ${action}`);
  }

  if (operation === 'stop-run') {
    if (check) return { checked: true, operation, runId: input.runId };
    const { run: record } = await readTrackedRun(projectRoot, input.runId, 0, 256);
    if (record.status !== 'running' || !isPidAlive(record.pid)) {
      return {
        runId: input.runId,
        stopped: false,
        status: record.status,
        note: 'Local runner is not active. Stopping a local runner never stops the remote Colab VM; use session-control stop to release compute.',
      };
    }
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch (error) {
      throw new Error(`Could not signal runner PID ${record.pid}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      runId: input.runId,
      stopped: true,
      signaledPid: record.pid,
      note: 'Sent SIGTERM to the local colab runner. The remote Colab VM remains active until stopped with session-control action="stop".',
    };
  }

  if (operation === 'flag-run') {
    if (check) return { checked: true, operation, runId: input.runId, kind: input.kind ?? 'note' };
    const { run: record, manifestPath } = await readTrackedRun(projectRoot, input.runId, 0, 1024);
    let graphRevision = null;
    try {
      const overview = await context.call('graph.read', { mode: 'overview' });
      graphRevision = overview?.revision ?? null;
    } catch {
      // optional enrichment
    }

    const imageArtifact = (record.artifacts || []).find((a) => /\.(png|jpg|jpeg|webp|svg)$/i.test(a.path) && /^[a-f0-9]{64}$/.test(a.sha256 || ''));
    let anchor;
    if (imageArtifact) {
      anchor = {
        kind: 'figure',
        figure: { path: imageArtifact.path, sha256: imageArtifact.sha256 },
        label: `Colab ${record.session || 'ephemeral'} · ${record.runId}`,
      };
    } else {
      const targetPath = record.file || manifestPath;
      const doc = await context.call('document.open', { path: targetPath });
      anchor = {
        kind: 'document',
        documentId: doc.id,
        version: doc.version,
        from: 0,
        to: Math.min(120, String(doc.content ?? '').length),
        path: doc.path,
      };
    }

    const noteChangeId = context.changeId(`flag:${record.runId}`);
    const suffix = createHash('sha256').update(noteChangeId).digest('hex').slice(0, 10);
    const annotationId = `colab-${record.runId.slice(0, 42)}-${suffix}`;
    const header = `[Colab ${record.session ?? 'ephemeral'} · ${record.status} · ${record.runId}]`;
    const annotation = await context.call('annotation.create', {
      annotationId,
      expectedVersion: 0,
      changeId: noteChangeId,
      kind: input.kind ?? 'note',
      text: `${header}\n${input.text}`,
      anchor,
    });
    return { annotation, anchor, graphRevision, runId: record.runId };
  }

  throw new Error(`Unknown operation: ${operation}`);
}
