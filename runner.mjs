import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_LOG_BYTES, atomicWriteJson, sha256File, stripAnsi } from './colab-cli.mjs';

async function main() {
  const specPath = process.argv[2];
  if (!specPath) process.exit(2);
  const spec = JSON.parse(await fs.readFile(specPath, 'utf8'));
  const { runDir, projectRoot, binary, args, stdinFile, watchOutputs = [], meta } = spec;
  const manifestPath = path.join(runDir, 'run.json');
  const logPath = path.join(runDir, 'output.log');

  const record = {
    ...meta,
    pid: process.pid,
    status: 'running',
    startedAt: meta.startedAt || new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    signal: null,
    truncated: false,
    artifacts: [],
  };
  await atomicWriteJson(manifestPath, record);
  await fs.writeFile(logPath, '', 'utf8');

  let writtenBytes = 0;
  let logQueue = Promise.resolve();
  const appendLog = (chunk) => {
    const clean = stripAnsi(chunk.toString('utf8'));
    if (!clean) return;
    logQueue = logQueue.then(async () => {
      if (writtenBytes >= MAX_LOG_BYTES) {
        record.truncated = true;
        return;
      }
      const buf = Buffer.from(clean, 'utf8');
      const remaining = MAX_LOG_BYTES - writtenBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      if (buf.length > remaining) record.truncated = true;
      await fs.appendFile(logPath, slice);
      writtenBytes += slice.length;
    }).catch(() => {});
  };

  let stdinData = null;
  if (stdinFile) {
    stdinData = await fs.readFile(stdinFile, 'utf8');
  }

  const child = spawn(binary, args, {
    cwd: projectRoot,
    env: { ...process.env, NO_COLOR: '1', CLICOLOR: '0', TERM: 'dumb' },
    stdio: [stdinData !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    shell: false,
  });

  const forwardStop = (sig) => {
    try { child.kill(sig); } catch {}
  };
  process.on('SIGTERM', () => forwardStop('SIGTERM'));
  process.on('SIGINT', () => forwardStop('SIGINT'));

  child.stdout?.on('data', appendLog);
  child.stderr?.on('data', appendLog);

  if (stdinData !== null && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(stdinData);
  }

  const outcome = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ code: null, signal: null, error: error.message }));
    child.on('close', (code, signal) => resolve({ code, signal, error: null }));
  });

  await logQueue;

  const artifacts = [];
  for (const relPath of watchOutputs) {
    const full = path.resolve(projectRoot, relPath);
    try {
      const stat = await fs.stat(full);
      if (stat.isFile()) {
        const digest = await sha256File(full);
        artifacts.push({ path: relPath, bytes: digest.bytes, sha256: digest.sha256 });
      }
    } catch {
      // optional output was not produced
    }
  }

  record.endedAt = new Date().toISOString();
  record.exitCode = outcome.code;
  record.signal = outcome.signal;
  record.artifacts = artifacts;
  if (outcome.error) {
    record.status = 'failed';
    record.error = outcome.error;
  } else if (outcome.signal) {
    record.status = 'stopped';
    record.error = `Local colab runner stopped by ${outcome.signal}. The remote Colab VM may still be active.`;
  } else if (outcome.code === 0) {
    record.status = 'completed';
  } else {
    record.status = 'failed';
    record.error = `colab exited with code ${outcome.code}`;
  }

  await atomicWriteJson(manifestPath, record);
  if (artifacts.length > 0) {
    await atomicWriteJson(path.join(runDir, 'provenance.json'), {
      runId: record.runId,
      kind: record.kind,
      session: record.session ?? null,
      auth: record.auth ?? null,
      sourceFile: record.file ?? null,
      recordedAt: record.endedAt,
      artifacts,
    });
  }
  await fs.rm(specPath, { force: true }).catch(() => {});
  if (stdinFile) await fs.rm(stdinFile, { force: true }).catch(() => {});
}

main().catch(async (error) => {
  try {
    const specPath = process.argv[2];
    if (specPath) {
      const spec = JSON.parse(await fs.readFile(specPath, 'utf8'));
      await atomicWriteJson(path.join(spec.runDir, 'run.json'), {
        ...spec.meta,
        pid: process.pid,
        status: 'failed',
        endedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } catch {}
  process.exit(1);
});
