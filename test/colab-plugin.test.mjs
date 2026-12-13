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
import { inferResourceDeclaration, parseCsvRows } from '../rho-bridge.mjs';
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
  console.log('.config/\\nsample_data/\\nmetrics.csv');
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
  const envFlags = [];
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === '--env' && rest[j + 1]) envFlags.push(rest[j + 1]);
  }
  const fIdx = rest.indexOf('-f');
  console.log('EXECUTED:' + (fIdx >= 0 ? rest[fIdx + 1] : 'stdin') + ' ENV:' + envFlags.join(';'));
  process.exit(0);
}
if (cmd === 'download') {
  const local = rest[rest.length - 1];
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, 'trial_id,lr,val_loss,accuracy\\ntrial_01,0.001,0.41,0.88\\ntrial_02,0.0003,0.29,0.94\\n');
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

test('parsers handle real colab CLI formats and CSV inference', async (t) => {
  const who = parseWhoami('Auth provider: adc\nEmail: dev@example.com\nExpires in: 59m\nScopes:\n  - openid\n  - https://www.googleapis.com/auth/colaboratory\n');
  assert.equal(who.email, 'dev@example.com');
  assert.equal(who.hasColaboratoryScope, true);

  const usage = parseUsage('Current balance: 2,499.82 compute units\nUsage rate: 0.00/hr\nActive assignments: 0');
  assert.equal(usage.balance, 2499.82);

  const parsed = parseSessionsOutput('[rho-demo-t4] gpu-t4-s-usw4b1-1kjazrgnyrxtc | Hardware: T4 | Shape: Standard | Variant: GPU');
  assert.equal(parsed.sessions[0].name, 'rho-demo-t4');
  assert.equal(parsed.sessions[0].accelerator, 'T4');

  const st = parseStatusOutput('[rho-demo-t4] gpu-t4-s-usw4b1-1kjazrgnyrxtc | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE');
  assert.equal(st.state, 'IDLE');
  assert.equal(st.accelerator, 'T4');

  const ls = parseLsOutput('.config/\nsample_data/\nmetrics.csv');
  assert.equal(ls.entries.length, 3);
  assert.equal(ls.entries[0].type, 'dir');
  assert.equal(ls.entries[2].type, 'file');

  const csvRows = parseCsvRows('trial_id,note,accuracy\nt1,"quoted, note",0.91\n');
  assert.equal(csvRows[1][1], 'quoted, note');

  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-colab-csv-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'metrics.csv'), 'trial_id,lr,accuracy,passed\nt1,0.001,0.91,true\nt2,0.0005,0.95,true\n');
  const inferred = await inferResourceDeclaration(root, 'metrics.csv');
  assert.equal(inferred.declaration.kind, 'table');
  assert.equal(inferred.declaration.format.key.column, 'trial_id');
  assert.deepEqual(inferred.numericColumns, ['lr', 'accuracy']);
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

test('cooperative Rho workflow: workspace-context, selection injection, auto resource.register, and non-destructive Studio split placement', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-colab-coop-'));
  t.after(async () => {
    delete process.env.COLAB_CLI_BIN;
    await fs.rm(root, { recursive: true, force: true });
  });
  const bin = await makeFakeColab(root);
  process.env.COLAB_CLI_BIN = bin;
  await fs.writeFile(path.join(root, 'train.py'), 'print("train")\n', 'utf8');

  const docId = 'a'.repeat(64);
  const tblResId = 'b'.repeat(64);
  const tblVer = 'c'.repeat(64);
  let compVersion = 1;
  let compRootId = 'root';
  let compNodes = [
    { id: 'root', kind: 'group', presentation: { mode: 'tabs' }, children: ['colab-workbench'] },
    {
      id: 'colab-workbench',
      kind: 'view',
      component: 'rho.extension.html',
      version: '1',
      props: { title: 'Colab Compute Deck', pluginId: 'colab.runtime', expectedDigest: 'd'.repeat(64), entryId: 'workbench' },
      bindings: {},
    },
  ];
  const registered = [];

  const mockCall = async (method, body) => {
    if (method === 'composition.read') {
      return { compositionId: 'workspace', version: compVersion, rootId: compRootId, nodes: compNodes, views: compNodes.filter((n) => n.kind === 'view') };
    }
    if (method === 'composition.apply') {
      assert.equal(body.expectedVersion, compVersion);
      compVersion++;
      for (const op of body.operations) {
        if (op.op === 'replace') { compRootId = op.rootId; compNodes = op.nodes; }
        if (op.op === 'insert') {
          const parent = compNodes.find((n) => n.id === op.parentId);
          parent.children.splice(op.index, 0, op.node.id);
          compNodes.push(op.node);
        }
      }
      return { compositionId: 'workspace', version: compVersion, rootId: compRootId, nodes: compNodes, availability: {} };
    }
    if (method === 'document.open' || method === 'document.read') {
      return { id: docId, path: 'train.py', version: 2, dirty: false, content: 'print("train")\n' };
    }
    if (method === 'resource.register') {
      const rec = { id: 'e'.repeat(63) + String(registered.length + 1), version: body.expectedDigest, kind: body.declaration.kind, path: body.declaration.path, format: body.declaration.format, bytes: 128 };
      registered.push(rec);
      return rec;
    }
    if (method === 'observation.snapshot') {
      return { resources: [{ id: tblResId, version: tblVer, kind: 'table', path: 'colab-runs/downloads/metrics.csv', bytes: 100, format: { encoding: 'csv', columns: [{ name: 'trial_id', type: 'string', nullValues: [] }, { name: 'lr', type: 'number', nullValues: [''] }, { name: 'accuracy', type: 'number', nullValues: [''] }], key: { column: 'trial_id', namespace: 'colab:metrics' } } }, ...registered] };
    }
    if (method === 'interaction.selection.read') {
      return { scope: body.scope, version: 1, selection: { resource: { id: tblResId, version: tblVer }, entities: ['trial_01', 'trial_02'] } };
    }
    if (method === 'annotation.list') {
      return [{ annotationId: 'n1', kind: 'question', status: 'open', anchor: { path: 'train.py' }, messages: [{ text: 'Try cosine LR?' }] }];
    }
    throw new Error('Unexpected delegated method: ' + method);
  };

  // 1. Open script in official rho.editor -> promotes solo Deck to horizontal split [colab-editors, colab-deck]
  const openEd = await run('open-in-studio', { target: 'editor', path: 'train.py' }, {
    projectRoot: root,
    invocationId: 'inv-open-ed',
    check: false,
    changeId: (l) => 'ext:inv-open-ed:' + l,
    call: mockCall,
  });
  assert.equal(openEd.alreadyOpen, false);
  assert.equal(compNodes.some((n) => n.component === 'rho.editor'), true);
  assert.equal(compNodes.some((n) => n.id === 'colab-workbench'), true, 'existing Colab Deck view must be preserved');

  // 2. Exec script with active table selection -> injects RHO_SELECTED_ENTITIES & auto-registers captured plot PNG in Rho Files
  const ex = await run('exec', {
    session: 'gpu-1',
    file: 'train.py',
    selectionChannel: `linked:${tblResId}@${tblVer}`,
    waitMs: 5000,
  }, {
    projectRoot: root,
    invocationId: 'inv-exec-sel',
    check: false,
    call: mockCall,
  });
  assert.equal(ex.run.status, 'completed');
  assert.match(ex.log.text, /RHO_SELECTED_ENTITIES=trial_01,trial_02/);
  assert.equal(ex.registeredResources.length, 1);
  assert.equal(ex.registeredResources[0].resource.kind, 'media');

  // 3. Transfer download CSV -> auto-registers table with inferred schema & key column
  const dl = await run('transfer', {
    session: 'gpu-1',
    direction: 'download',
    remotePath: '/content/metrics.csv',
    localPath: 'colab-runs/downloads/metrics.csv',
    waitMs: 5000,
  }, {
    projectRoot: root,
    invocationId: 'inv-dl-csv',
    check: false,
    call: mockCall,
  });
  assert.equal(dl.run.status, 'completed');
  assert.equal(dl.registeredResources.length, 1);
  assert.equal(dl.registeredResources[0].resource.kind, 'table');
  assert.deepEqual(dl.registeredResources[0].numericColumns, ['lr', 'val_loss', 'accuracy']);

  // 4. Open downloaded CSV in official rho.table AND rho.scatter
  const openTbl = await run('open-in-studio', { target: 'table', path: 'colab-runs/downloads/metrics.csv' }, {
    projectRoot: root,
    invocationId: 'inv-open-tbl',
    check: false,
    changeId: (l) => 'ext:inv-open-tbl:' + l,
    call: mockCall,
  });
  assert.equal(openTbl.alreadyOpen, false);
  assert.equal(compNodes.some((n) => n.component === 'rho.table'), true);

  const openScatter = await run('open-in-studio', { target: 'scatter', path: 'colab-runs/downloads/metrics.csv', x: 'lr', y: 'accuracy' }, {
    projectRoot: root,
    invocationId: 'inv-open-sc',
    check: false,
    changeId: (l) => 'ext:inv-open-sc:' + l,
    call: mockCall,
  });
  assert.equal(openScatter.alreadyOpen, false);
  assert.equal(compNodes.some((n) => n.component === 'rho.scatter'), true);

  // 5. workspace-context reads open editor + open table + live linked selection + open Rho notes
  const ctx = await run('workspace-context', { compositionId: 'workspace' }, {
    projectRoot: root,
    invocationId: 'inv-ws-ctx',
    check: false,
    call: mockCall,
  });
  assert.equal(ctx.editorDocuments[0].path, 'train.py');
  assert.equal(ctx.openTables.length, 1);
  assert.deepEqual(ctx.selections[0].entities, ['trial_01', 'trial_02']);
  assert.equal(ctx.openNotes.length, 1);
});
