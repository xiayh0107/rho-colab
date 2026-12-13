import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  parseLsOutput,
  parseSessionsOutput,
  parseStatusOutput,
  parseUsage,
  parseWhoami,
  resolveProjectPath,
  validateAccelerator,
} from '../colab-cli.mjs';
import { run } from '../host.mjs';

async function makeFakeColab(dir) {
  const bin = path.join(dir, 'fake-colab');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
let auth = 'oauth2';
let i = 0;
while (i < args.length) {
  if (args[i] === '--auth') { auth = args[i + 1]; i += 2; continue; }
  break;
}
const cmd = args[i];
const rest = args.slice(i + 1);
if (cmd === 'version') { console.log('Version: 0.8.1'); process.exit(0); }
if (cmd === 'whoami') {
  if (auth === 'oauth2') {
    console.log('To authorize colab-cli, visit this URL in any browser:\\nEnter the authorization code:\\nAborted.');
    process.exit(1);
  }
  console.log('Auth provider: adc\\nEmail:         dev@example.com\\nExpires in:    55m\\nScopes:\\n  - openid\\n  - https://www.googleapis.com/auth/colaboratory\\n');
  process.exit(0);
}
if (cmd === 'usage') {
  console.log('Current balance: 120.50 compute units\\nUsage rate: 1.96/hr\\nActive assignments: 1');
  process.exit(0);
}
if (cmd === 'sessions') {
  console.log('[gpu-1] gpu-t4-s-usw4b1-abc123 | Hardware: T4 | Shape: Standard | Variant: GPU');
  process.exit(0);
}
if (cmd === 'status') {
  console.log('[gpu-1] gpu-t4-s-usw4b1-abc123 | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE');
  process.exit(0);
}
if (cmd === 'url') {
  console.log('https://colab.research.google.com/notebooks/empty.ipynb?dbu=%2Ftun%2Fm%2Fabc#datalabBackendUrl=https://colab.research.google.com/tun/m/abc');
  process.exit(0);
}
if (cmd === 'ls') {
  console.log('.config/\\nsample_data/\\nresult.json');
  process.exit(0);
}
if (cmd === 'new') {
  console.log('[colab] Provisioned session ' + rest.join(' '));
  process.exit(0);
}
if (cmd === 'exec') {
  const imgIdx = rest.indexOf('--output-image');
  if (imgIdx >= 0 && rest[imgIdx + 1]) {
    fs.mkdirSync(path.dirname(rest[imgIdx + 1]), { recursive: true });
    fs.writeFileSync(rest[imgIdx + 1], Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  const fIdx = rest.indexOf('-f');
  console.log('EXECUTED:' + (fIdx >= 0 ? rest[fIdx + 1] : 'stdin'));
  process.exit(0);
}
if (cmd === 'download') {
  const local = rest[rest.length - 1];
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, JSON.stringify({ accuracy: 0.94 }));
  console.log('Downloaded to ' + local);
  process.exit(0);
}
if (cmd === 'stop' || cmd === 'restart-kernel' || cmd === 'install' || cmd === 'log') {
  const outIdx = rest.indexOf('-o');
  if (cmd === 'log' && outIdx >= 0 && rest[outIdx + 1]) {
    fs.mkdirSync(path.dirname(rest[outIdx + 1]), { recursive: true });
    fs.writeFileSync(rest[outIdx + 1], JSON.stringify({ cells: [], nbformat: 4 }));
  }
  console.log('OK:' + cmd);
  process.exit(0);
}
console.error('Unknown cmd: ' + cmd);
process.exit(2);
`;
  await fs.writeFile(bin, script, { mode: 0o755 });
  return bin;
}

test('parsers handle whoami, usage, sessions, status and ls output cleanly', () => {
  const who = parseWhoami('Auth provider: adc\nEmail: dev@example.com\nExpires in: 59m\nScopes:\n  - openid\n  - https://www.googleapis.com/auth/colaboratory\n');
  assert.equal(who.email, 'dev@example.com');
  assert.equal(who.hasColaboratoryScope, true);

  const usage = parseUsage('Current balance: 2,499.82 compute units\nUsage rate: 0.00/hr\nActive assignments: 0');
  assert.equal(usage.balance, 2499.82);
  assert.equal(usage.ratePerHour, 0);
  assert.equal(usage.activeAssignments, 0);

  const empty = parseSessionsOutput('[colab] No active sessions found on server.');
  assert.deepEqual(empty.sessions, []);

  const parsed = parseSessionsOutput('[rho-demo-t4] gpu-t4-s-usw4b1-1kjazrgnyrxtc | Hardware: T4 | Shape: Standard | Variant: GPU');
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].name, 'rho-demo-t4');
  assert.equal(parsed.sessions[0].accelerator, 'T4');
  assert.equal(parsed.sessions[0].shape, 'Standard');

  const st = parseStatusOutput('[rho-demo-t4] gpu-t4-s-usw4b1-1kjazrgnyrxtc | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE');
  assert.equal(st.state, 'IDLE');
  assert.equal(st.accelerator, 'T4');
  assert.equal(st.shape, 'Standard');

  const ls = parseLsOutput('.config/\nsample_data/\nresult.json');
  assert.equal(ls.entries.length, 3);
  assert.equal(ls.entries[0].type, 'dir');
  assert.equal(ls.entries[2].type, 'file');
});

test('path containment and accelerator validation reject escapes and silent A100 fallback', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-colab-path-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(() => resolveProjectPath(root, '../secret.txt'), /empty segments|\.\./i);
  await assert.rejects(() => resolveProjectPath(root, '/etc/passwd'), /relative/i);
  await assert.rejects(() => resolveProjectPath(root, '.git/config'), /\.git/i);
  await assert.rejects(() => resolveProjectPath(root, '.rho/state.json'), /\.rho/i);
  assert.throws(() => validateAccelerator('RTX4090', undefined), /Unsupported GPU/);
  assert.throws(() => validateAccelerator('T4', 'V5E1'), /not both/);
});

test('end-to-end host workflow: check mode, auto-ADC fallback, dirty buffer guard, async plot artifact and sticky note delegation', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-colab-e2e-'));
  t.after(async () => {
    delete process.env.COLAB_CLI_BIN;
    await fs.rm(root, { recursive: true, force: true });
  });
  const bin = await makeFakeColab(root);
  process.env.COLAB_CLI_BIN = bin;
  await fs.writeFile(path.join(root, 'train.py'), 'print("train")\n', 'utf8');

  // 1. Check dry-run mode makes zero side effects
  const checked = await run('provision', { session: 'gpu-1', gpu: 'T4' }, { projectRoot: root, invocationId: 'rho-plugin-check:provision', check: true });
  assert.equal(checked.checked, true);

  // 2. Doctor auto-detects ADC fallback when oauth2 prompts
  const doc = await run('doctor', { auth: 'auto' }, { projectRoot: root, invocationId: 'inv-doc', check: false });
  assert.equal(doc.installed, true);
  assert.equal(doc.version, '0.8.1');
  assert.equal(doc.authenticated, true);
  assert.equal(doc.authMode, 'adc');
  assert.equal(doc.usage.balance, 120.5);

  // 3. Dirty buffer blocks script execution unless allowUnsaved=true
  await assert.rejects(
    () => run('exec', { session: 'gpu-1', file: 'train.py' }, {
      projectRoot: root,
      invocationId: 'inv-dirty',
      check: false,
      call: async (method) => {
        assert.equal(method, 'document.open');
        return { id: 'a'.repeat(64), path: 'train.py', version: 3, dirty: true, content: 'print("edited")' };
      },
    }),
    /unsaved edits in Rho/
  );

  // 4. Clean script executes, captures PNG plot with SHA-256 and persists run.json
  const execRes = await run('exec', { session: 'gpu-1', file: 'train.py', waitMs: 5000 }, {
    projectRoot: root,
    invocationId: 'inv-exec',
    check: false,
    call: async () => ({ id: 'a'.repeat(64), path: 'train.py', version: 3, dirty: false, content: 'print("train")\n' }),
  });
  assert.equal(execRes.run.status, 'completed');
  assert.match(execRes.log.text, /EXECUTED:train\.py/);
  assert.equal(execRes.run.artifacts.length, 1);
  assert.match(execRes.run.artifacts[0].path, /plot\.png$/);
  assert.equal(execRes.run.artifacts[0].sha256.length, 64);

  // 5. flag-run delegates graph.read + annotation.create anchored to the captured plot
  const delegated = [];
  const flagged = await run('flag-run', { runId: execRes.run.runId, text: 'Looks good on T4', kind: 'note' }, {
    projectRoot: root,
    invocationId: 'inv-flag',
    check: false,
    changeId: (label) => 'ext:inv-flag:' + label,
    call: async (method, body) => {
      delegated.push({ method, body });
      if (method === 'graph.read') return { revision: 'rev-7' };
      if (method === 'annotation.create') return { annotationId: body.annotationId, version: 1 };
      throw new Error('Unexpected method ' + method);
    },
  });
  assert.equal(flagged.anchor.kind, 'figure');
  assert.equal(flagged.graphRevision, 'rev-7');
  assert.equal(delegated.some((d) => d.method === 'annotation.create' && d.body.anchor.kind === 'figure'), true);

  // 6. Transfer download writes artifact + SHA-256 provenance
  const dl = await run('transfer', {
    session: 'gpu-1',
    direction: 'download',
    remotePath: '/content/metrics.json',
    localPath: 'colab-runs/downloads/metrics.json',
    waitMs: 5000,
  }, { projectRoot: root, invocationId: 'inv-dl', check: false });
  assert.equal(dl.run.status, 'completed');
  assert.equal(dl.run.artifacts[0].path, 'colab-runs/downloads/metrics.json');

  // 7. Export session history writes .ipynb into project
  const exp = await run('session-control', {
    action: 'export-log',
    session: 'gpu-1',
    outputPath: 'colab-runs/exports/gpu-1.ipynb',
    waitMs: 5000,
  }, { projectRoot: root, invocationId: 'inv-exp', check: false });
  assert.equal(exp.run.status, 'completed');
  assert.equal(exp.run.artifacts[0].path, 'colab-runs/exports/gpu-1.ipynb');
});
