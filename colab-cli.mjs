import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const ALLOWED_GPUS = ['T4', 'L4', 'G4', 'A100', 'H100'];
export const ALLOWED_TPUS = ['V5E1', 'V6E1'];
export const RUNS_DIR = 'colab-runs';
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
export const SESSION_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const PACKAGE_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._\-\[\],<>=!~:@/+ ]{0,127}$/;

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

export async function findColabBinary(env = process.env) {
  if (env.COLAB_CLI_BIN) {
    try {
      await fs.access(env.COLAB_CLI_BIN, fs.constants.X_OK);
      return env.COLAB_CLI_BIN;
    } catch {
      return null;
    }
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const exe = process.platform === 'win32' ? 'colab.exe' : 'colab';
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const extraDirs = process.platform === 'win32'
    ? [
        path.join(home, '.local', 'bin'),
        path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Scripts'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
      ];
  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, exe);
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      if (process.platform !== 'win32') await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching
    }
  }
  return null;
}

export function buildColabArgs(authMode, subcommandArgs) {
  const prefix = authMode === 'adc' ? ['--auth', 'adc'] : authMode === 'oauth2' ? ['--auth', 'oauth2'] : [];
  return [...prefix, ...subcommandArgs];
}

export function isInteractiveAuthPrompt(text) {
  const clean = stripAnsi(text);
  return /To authorize colab-cli|Enter the authorization code|application_default_credentials\.json was not found|Could not automatically determine credentials|DefaultCredentialsError/i.test(clean);
}

export async function runColabCommand(binary, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const cwd = options.cwd ?? process.cwd();
  const stdinText = options.stdinText;

  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1', CLICOLOR: '0', TERM: 'dumb', ...(options.env ?? {}) },
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    const append = (current, chunk) => {
      const text = chunk.toString('utf8');
      if (Buffer.byteLength(current + text) > maxBytes) {
        truncated = true;
        return (current + text).slice(0, maxBytes);
      }
      return current + text;
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: stderr || error.message, truncated, timedOut, spawnError: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), truncated, timedOut });
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }
  });
}

export function parseWhoami(text) {
  const clean = stripAnsi(text);
  const provider = clean.match(/Auth provider:\s*(\S+)/i)?.[1] ?? null;
  const email = clean.match(/Email:\s*(\S+)/i)?.[1] ?? null;
  const expiresIn = clean.match(/Expires in:\s*(.+)/i)?.[1]?.trim() ?? null;
  const scopes = [];
  for (const line of clean.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+(\S+)/);
    if (m) scopes.push(m[1]);
  }
  const hasColaboratoryScope = scopes.some((s) => s.includes('colaboratory'));
  return { provider, email, expiresIn, scopes, hasColaboratoryScope };
}

export function parseUsage(text) {
  const clean = stripAnsi(text);
  const balanceRaw = clean.match(/Current balance:\s*([0-9.,]+)\s*compute units/i)?.[1];
  const rateRaw = clean.match(/Usage rate:\s*([0-9.,]+)\/hr/i)?.[1];
  const activeRaw = clean.match(/Active assignments:\s*(\d+)/i)?.[1];
  return {
    balance: balanceRaw !== undefined ? Number(balanceRaw.replace(/,/g, '')) : null,
    ratePerHour: rateRaw !== undefined ? Number(rateRaw.replace(/,/g, '')) : null,
    activeAssignments: activeRaw !== undefined ? Number(activeRaw) : null,
    raw: clean.trim(),
  };
}

export async function readLocalColabSessionsFile(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const file = path.join(base, 'colab-cli', 'sessions.json');
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    const entries = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray(raw.sessions)
        ? raw.sessions
        : raw && typeof raw === 'object'
          ? Object.entries(raw).map(([name, value]) => ({ name, ...(value && typeof value === 'object' ? value : {}) }))
          : [];
    return {
      path: file,
      exists: true,
      sessions: entries.map((item) => ({
        name: item.name ?? item.session ?? null,
        accelerator: item.accelerator ?? item.gpu ?? item.tpu ?? item.variant ?? null,
        shape: item.shape ?? null,
        endpoint: item.endpoint ? String(item.endpoint).slice(0, 24) + (String(item.endpoint).length > 24 ? '…' : '') : null,
        createdAt: item.created_at ?? item.createdAt ?? null,
      })),
    };
  } catch {
    return { path: file, exists: false, sessions: [] };
  }
}

function parseBracketSessionLine(line) {
  // Real google-colab-cli 0.8.x format:
  // [rho-demo-t4] gpu-t4-s-usw4b1-1kjazrgnyrxtc | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE
  const match = line.match(/^\[([^\]]+)\]\s+(\S+)(?:\s*\|\s*(.*))?$/);
  if (!match) return null;
  const name = match[1].trim();
  const endpoint = match[2].trim();
  const fields = {};
  if (match[3]) {
    for (const part of match[3].split('|')) {
      const kv = part.trim().match(/^([A-Za-z][A-Za-z0-9 _/-]{0,32}):\s*(.+)$/);
      if (kv) fields[kv[1].trim().toLowerCase().replace(/\s+/g, '_')] = kv[2].trim();
    }
  }
  const hardware = fields.hardware || fields.accelerator || fields.gpu || fields.tpu || fields.variant || 'CPU';
  const detailParts = [
    fields.shape ? `Shape: ${fields.shape}` : null,
    fields.variant && fields.variant !== hardware ? fields.variant : null,
    endpoint ? `${endpoint.slice(0, 22)}${endpoint.length > 22 ? '…' : ''}` : null,
  ].filter(Boolean);
  return {
    name,
    endpoint,
    accelerator: hardware,
    shape: fields.shape || null,
    variant: fields.variant || null,
    status: fields.status || null,
    detail: detailParts.join(' · ') || null,
    orphan: name === '?',
    fields,
  };
}

export function parseSessionsOutput(text) {
  const clean = stripAnsi(text).trim();
  if (!clean || /No active sessions found/i.test(clean)) {
    return { sessions: [], raw: clean };
  }
  const sessions = [];
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^[╭╰├│─═┌└┬┴┼]+$/.test(line.replace(/\s+/g, ''))) continue;
    if (/^\[colab\]/i.test(line)) continue;
    const bracket = parseBracketSessionLine(line);
    if (bracket) {
      sessions.push(bracket);
      continue;
    }
    // Rich table row fallback: │ name │ accelerator │ status │ ... │
    if (line.startsWith('│') && line.endsWith('│')) {
      const cells = line.slice(1, -1).split('│').map((c) => c.trim());
      if (cells.length >= 2 && !/^(session|name)$/i.test(cells[0])) {
        sessions.push({
          name: cells[0],
          accelerator: cells[1] || 'CPU',
          status: cells[2] || null,
          detail: cells.slice(3).filter(Boolean).join(' · ') || null,
        });
      }
      continue;
    }
    const bullet = line.match(/^[-*]\s+([A-Za-z0-9._-]+)(?:\s+\(([^)]+)\))?(.*)$/);
    if (bullet) {
      sessions.push({
        name: bullet[1],
        accelerator: bullet[2] || null,
        status: bullet[3]?.trim() || null,
        detail: null,
      });
      continue;
    }
    const cols = line.split(/\s{2,}/).filter(Boolean);
    if (cols.length >= 2 && SESSION_NAME_RE.test(cols[0]) && !/^(name|session|endpoint)$/i.test(cols[0])) {
      sessions.push({
        name: cols[0],
        accelerator: cols[1] || null,
        status: cols[2] || null,
        detail: cols.slice(3).join(' · ') || null,
      });
    }
  }
  return { sessions, raw: clean };
}

export function parseStatusOutput(text) {
  const clean = stripAnsi(text).trim();
  const fields = {};
  let bracket = null;
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!bracket) {
      const parsed = parseBracketSessionLine(trimmed);
      if (parsed) {
        bracket = parsed;
        Object.assign(fields, parsed.fields);
        continue;
      }
    }
    const m = trimmed.match(/^([A-Za-z][A-Za-z0-9 _/-]{1,32}):\s*(.+?)\s*$/);
    if (m) fields[m[1].trim().toLowerCase().replace(/\s+/g, '_')] = m[2].trim();
  }
  const stateMatch = clean.match(/\b(IDLE|BUSY|STARTING|STOPPED|DISCONNECTED)\b/i);
  return {
    name: bracket?.name ?? fields.session ?? null,
    endpoint: bracket?.endpoint ?? null,
    state: stateMatch ? stateMatch[1].toUpperCase() : (bracket?.status || fields.status || fields.state || null),
    accelerator: bracket?.accelerator || fields.hardware || fields.accelerator || fields.gpu || fields.tpu || null,
    shape: bracket?.shape || fields.shape || fields.machine_shape || null,
    variant: bracket?.variant || fields.variant || null,
    fields,
    raw: clean,
  };
}

export function parseLsOutput(text) {
  const clean = stripAnsi(text).trim();
  if (!clean) return { entries: [], raw: '' };
  const entries = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\[colab\]/i.test(line) || /^[╭╰├─═┌└]+$/.test(line.replace(/\s+/g, ''))) continue;
    if (line.startsWith('│') && line.endsWith('│')) {
      const cells = line.slice(1, -1).split('│').map((c) => c.trim());
      if (cells.length >= 1 && !/^(name|file|path)$/i.test(cells[0])) {
        entries.push({ name: cells[0], type: cells[1] || (cells[0].endsWith('/') ? 'dir' : 'file'), size: cells[2] || null });
      }
      continue;
    }
    if (/^(total\s+\d+|name\s+size)/i.test(line)) continue;
    const parts = line.split(/\s+/);
    const name = parts[parts.length - 1];
    entries.push({ name, type: name.endsWith('/') ? 'dir' : 'file', size: parts.length > 1 ? parts[0] : null });
  }
  return { entries, raw: clean };
}

export function extractColabUrl(text) {
  const clean = stripAnsi(text);
  const match = clean.match(/https:\/\/[^\s"'<>]+/);
  return match ? match[0] : null;
}

export async function resolveAuthMode(binary, requested = 'auto', cwd = process.cwd()) {
  const probe = async (mode) => {
    const res = await runColabCommand(binary, buildColabArgs(mode, ['whoami']), { cwd, timeoutMs: 12000 });
    const combined = `${res.stdout}\n${res.stderr}`;
    if (res.code === 0 && !isInteractiveAuthPrompt(combined)) {
      const info = parseWhoami(combined);
      return { ok: true, mode, info, raw: combined.trim() };
    }
    return {
      ok: false,
      mode,
      needsInteractiveLogin: isInteractiveAuthPrompt(combined),
      error: (res.stderr || res.stdout || `whoami exited ${res.code}`).trim().slice(0, 600),
    };
  };

  if (requested === 'oauth2' || requested === 'adc') {
    const result = await probe(requested);
    return {
      resolved: result.ok ? requested : null,
      requested,
      probes: { [requested]: result },
    };
  }

  // Auto mode: probe oauth2 and adc in parallel (non-interactive, closed stdin).
  const [oauth, adc] = await Promise.all([probe('oauth2'), probe('adc')]);
  const resolved = oauth.ok ? 'oauth2' : adc.ok ? 'adc' : null;
  return {
    resolved,
    requested,
    probes: { oauth2: oauth, adc },
  };
}

export async function resolveProjectPath(projectRoot, relativePath, options = {}) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new Error('Path must be a non-empty project-relative string.');
  }
  const normalized = relativePath.trim().replace(/\\/g, '/');
  if (path.isAbsolute(normalized) || normalized.startsWith('/')) {
    throw new Error('Path must be relative to the Rho project root.');
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || seg === '')) {
    throw new Error('Path cannot contain ".", "..", or empty segments.');
  }
  if (segments[0] === '.git' || segments[0] === '.rho') {
    throw new Error('Path cannot target internal .git or .rho directories.');
  }
  const realRoot = await fs.realpath(projectRoot);
  const fullPath = path.resolve(realRoot, normalized);
  if (!fullPath.startsWith(realRoot + path.sep)) {
    throw new Error('Path escapes the Rho project root.');
  }
  if (options.mustExist) {
    const realTarget = await fs.realpath(fullPath);
    if (!realTarget.startsWith(realRoot + path.sep)) {
      throw new Error('Symlink target escapes the Rho project root.');
    }
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${normalized}`);
    return { relative: normalized, full: realTarget, stat };
  }
  // For output paths, ensure nearest existing ancestor stays inside realRoot
  let cursor = path.dirname(fullPath);
  while (cursor.length >= realRoot.length) {
    try {
      const realAncestor = await fs.realpath(cursor);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
        throw new Error('Output parent symlink escapes the Rho project root.');
      }
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
  return { relative: normalized, full: fullPath };
}

export function sanitizeRemotePath(remotePath) {
  if (typeof remotePath !== 'string' || !remotePath.trim()) {
    throw new Error('Remote path must be a non-empty string.');
  }
  const cleaned = remotePath.trim();
  if (/[\x00-\x1f\x7f]/.test(cleaned) || cleaned.startsWith('-')) {
    throw new Error('Remote path contains invalid control characters or leading dash.');
  }
  return cleaned;
}

export function validateSessionName(name) {
  if (typeof name !== 'string' || !SESSION_NAME_RE.test(name)) {
    throw new Error('Session name must match ^[a-z0-9][a-z0-9._-]{0,47}$.');
  }
  return name;
}

export function validateAccelerator(gpu, tpu) {
  if (gpu && tpu) {
    throw new Error('Specify either gpu or tpu, not both.');
  }
  if (gpu !== undefined && !ALLOWED_GPUS.includes(gpu)) {
    throw new Error(`Unsupported GPU "${gpu}". Allowed: ${ALLOWED_GPUS.join(', ')}.`);
  }
  if (tpu !== undefined && !ALLOWED_TPUS.includes(tpu)) {
    throw new Error(`Unsupported TPU "${tpu}". Allowed: ${ALLOWED_TPUS.join(', ')}.`);
  }
}

export function buildEnvFlags(envMap) {
  if (!envMap) return [];
  const flags = [];
  for (const [key, value] of Object.entries(envMap)) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid remote environment variable name: "${key}".`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`Invalid value for remote environment variable "${key}".`);
    }
    flags.push('--env', `${key}=${value}`);
  }
  return flags;
}

export async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

export async function atomicWriteJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, filePath);
}

export function makeRunId(kind, invocationId) {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const short = createHash('sha256').update(`${kind}:${invocationId}:${Date.now()}`).digest('hex').slice(0, 8);
  return `${kind}-${stamp}-${short}`;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function listTrackedRuns(projectRoot, limit = 20) {
  const base = path.join(projectRoot, RUNS_DIR);
  let entries;
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(base, entry.name, 'run.json');
    try {
      const record = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (record.status === 'running' && !isPidAlive(record.pid)) {
        record.status = 'unknown';
        record.note = 'Local runner process is no longer alive before recording completion. Observe the Colab session before re-submitting.';
      }
      runs.push(record);
    } catch {
      // ignore non-run folders like downloads/exports
    }
  }
  runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return runs.slice(0, limit);
}

export async function readTrackedRun(projectRoot, runId, offset = 0, maxBytes = 32768) {
  const manifestRel = path.posix.join(RUNS_DIR, runId, 'run.json');
  const resolved = await resolveProjectPath(projectRoot, manifestRel, { mustExist: true });
  const record = JSON.parse(await fs.readFile(resolved.full, 'utf8'));
  const alive = record.status === 'running' ? isPidAlive(record.pid) : false;
  if (record.status === 'running' && !alive) {
    record.status = 'unknown';
    record.note = 'Local runner process is no longer running before exit was recorded. Inspect the remote Colab session rather than blindly re-running.';
  }
  const logFull = path.join(path.dirname(resolved.full), 'output.log');
  let logText = '';
  let totalBytes = 0;
  let nextOffset = offset;
  let more = false;
  try {
    const stat = await fs.stat(logFull);
    totalBytes = stat.size;
    if (offset < totalBytes) {
      const toRead = Math.min(maxBytes, totalBytes - offset);
      const fh = await fs.open(logFull, 'r');
      try {
        const buf = Buffer.alloc(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        logText = stripAnsi(buf.subarray(0, bytesRead).toString('utf8'));
        nextOffset = offset + bytesRead;
        more = nextOffset < totalBytes;
      } finally {
        await fh.close();
      }
    }
  } catch {
    // no log file yet
  }
  return {
    run: record,
    manifestPath: manifestRel,
    log: {
      path: path.posix.join(RUNS_DIR, runId, 'output.log'),
      offset,
      nextOffset,
      totalBytes,
      more,
      text: logText,
    },
  };
}
