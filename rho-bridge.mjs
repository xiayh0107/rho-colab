import * as fs from 'node:fs/promises';
import path from 'node:path';
import { resolveProjectPath, sha256File } from './colab-cli.mjs';

const MEDIA_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

const PREFERRED_KEY_NAMES = ['id', 'run_id', 'trial_id', 'sample_id', 'gene_id', 'entity_id', 'trial', 'sample', 'name', 'key', 'epoch'];

export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const input = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  return rows;
}

function inferColumnType(values) {
  const nonEmpty = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
  if (!nonEmpty.length) return 'string';
  if (nonEmpty.every((v) => typeof v === 'boolean' || /^(true|false)$/i.test(String(v).trim()))) {
    return 'boolean';
  }
  if (nonEmpty.every((v) => {
    if (typeof v === 'number') return Number.isFinite(v);
    const s = String(v).trim();
    return s !== '' && Number.isFinite(Number(s));
  })) {
    return 'number';
  }
  return 'string';
}

function pickKeyColumn(headers, rowObjects, relativePath) {
  if (!rowObjects.length) return null;
  const isUniqueNonEmpty = (col) => {
    const seen = new Set();
    for (const r of rowObjects) {
      const raw = r[col];
      if (raw === null || raw === undefined) return false;
      const str = String(raw).trim();
      if (!str || seen.has(str)) return false;
      seen.add(str);
    }
    return seen.size === rowObjects.length;
  };
  const lowerToActual = new Map(headers.map((h) => [h.toLowerCase(), h]));
  for (const preferred of PREFERRED_KEY_NAMES) {
    const actual = lowerToActual.get(preferred);
    if (actual && isUniqueNonEmpty(actual)) {
      const ns = 'colab:' + path.basename(relativePath, path.extname(relativePath)).replace(/[^A-Za-z0-9._-]/g, '_');
      return { column: actual, namespace: ns };
    }
  }
  for (const header of headers) {
    if (isUniqueNonEmpty(header)) {
      const ns = 'colab:' + path.basename(relativePath, path.extname(relativePath)).replace(/[^A-Za-z0-9._-]/g, '_');
      return { column: header, namespace: ns };
    }
  }
  return null;
}

export async function inferResourceDeclaration(projectRoot, relativePath, options = {}) {
  const resolved = await resolveProjectPath(projectRoot, relativePath, { mustExist: true });
  const ext = path.extname(resolved.relative).toLowerCase();
  const { sha256, bytes } = await sha256File(resolved.full);

  if (MEDIA_EXT_MIME[ext]) {
    return {
      relative: resolved.relative,
      sha256,
      bytes,
      numericColumns: [],
      declaration: {
        path: resolved.relative,
        kind: 'media',
        format: { mimeType: MEDIA_EXT_MIME[ext] },
      },
    };
  }

  if (ext === '.csv') {
    const raw = await fs.readFile(resolved.full, 'utf8');
    const matrix = parseCsvRows(raw);
    if (matrix.length < 2) {
      throw new Error(`CSV "${resolved.relative}" needs a header row and at least one data row to register as a Rho table.`);
    }
    const headers = matrix[0].map((h) => h.trim()).filter(Boolean);
    if (!headers.length || new Set(headers).size !== headers.length) {
      throw new Error(`CSV "${resolved.relative}" has empty or duplicate column headers.`);
    }
    const dataRows = matrix.slice(1).map((cells) => {
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = cells[idx] ?? ''; });
      return obj;
    });
    const columns = headers.map((name) => {
      const type = inferColumnType(dataRows.map((r) => r[name]));
      return { name, type, nullValues: type === 'string' ? [] : [''] };
    });
    const key = options.keyColumn
      ? { column: options.keyColumn, namespace: options.namespace || ('colab:' + path.basename(resolved.relative, '.csv')) }
      : pickKeyColumn(headers, dataRows, resolved.relative);
    const numericColumns = columns.filter((c) => c.type === 'number').map((c) => c.name);
    return {
      relative: resolved.relative,
      sha256,
      bytes,
      rowCount: dataRows.length,
      numericColumns,
      declaration: {
        path: resolved.relative,
        kind: 'table',
        format: { encoding: 'csv', columns, key },
      },
    };
  }

  if (ext === '.json') {
    const parsed = JSON.parse(await fs.readFile(resolved.full, 'utf8'));
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((row) => row && typeof row === 'object' && !Array.isArray(row))) {
      const headers = [...new Set(parsed.flatMap((row) => Object.keys(row)))].filter(Boolean);
      if (!headers.length) throw new Error(`JSON rows file "${resolved.relative}" has no columns.`);
      const columns = headers.map((name) => {
        const type = inferColumnType(parsed.map((r) => r[name]));
        return { name, type, nullValues: type === 'string' ? [] : [''] };
      });
      const key = options.keyColumn
        ? { column: options.keyColumn, namespace: options.namespace || ('colab:' + path.basename(resolved.relative, '.json')) }
        : pickKeyColumn(headers, parsed, resolved.relative);
      const numericColumns = columns.filter((c) => c.type === 'number').map((c) => c.name);
      return {
        relative: resolved.relative,
        sha256,
        bytes,
        rowCount: parsed.length,
        numericColumns,
        declaration: {
          path: resolved.relative,
          kind: 'table',
          format: { encoding: 'json-rows', columns, key },
        },
      };
    }
    throw new Error(`JSON file "${resolved.relative}" is not a flat array of row objects; open it in Rho Editor instead.`);
  }

  throw new Error(`Unsupported artifact type "${ext || '(none)'}" for Rho Files table/media registration.`);
}

export async function registerArtifactInRho(context, projectRoot, relativePath, options = {}) {
  const inferred = await inferResourceDeclaration(projectRoot, relativePath, options);
  const resource = await context.call('resource.register', {
    declaration: inferred.declaration,
    expectedDigest: inferred.sha256,
  });
  return {
    resource: {
      id: resource.id,
      version: resource.version,
      kind: resource.kind ?? inferred.declaration.kind,
      path: resource.path ?? inferred.relative,
      bytes: resource.bytes ?? inferred.bytes,
      format: resource.format ?? inferred.declaration.format,
    },
    numericColumns: inferred.numericColumns,
    rowCount: inferred.rowCount ?? null,
  };
}

export function linkedSelectionScopeId(resourceId, resourceVersion) {
  const part = (v) => String(v ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
  return `linked:${part(resourceId)}@${part(resourceVersion)}`;
}

export function extractRegisteredNumericColumns(resource) {
  const cols = resource?.format?.columns;
  if (!Array.isArray(cols)) return [];
  return cols.filter((c) => c?.type === 'number' && typeof c.name === 'string').map((c) => c.name);
}

export async function readWorkspaceContext(context, compositionId = 'workspace') {
  let composition = null;
  try {
    composition = await context.call('composition.read', { compositionId });
  } catch {
    composition = null;
  }

  const views = Array.isArray(composition?.views)
    ? composition.views
    : Array.isArray(composition?.nodes)
      ? composition.nodes.filter((n) => n.kind === 'view')
      : [];

  const editorDocuments = [];
  const openTables = [];
  const openMedia = [];
  const openScatters = [];
  const seenDocIds = new Set();

  for (const view of views) {
    if (view.component === 'rho.editor' && view.bindings?.document?.documentId) {
      const docId = view.bindings.document.documentId;
      if (seenDocIds.has(docId)) continue;
      seenDocIds.add(docId);
      try {
        const doc = await context.call('document.read', { documentId: docId });
        editorDocuments.push({
          viewId: view.id,
          documentId: doc.id,
          path: doc.path,
          version: doc.version,
          dirty: Boolean(doc.dirty),
          isPython: /\.(py|ipynb)$/i.test(doc.path),
        });
      } catch {
        // document may not be readable under caller grant
      }
    } else if (view.component === 'rho.table' && view.bindings?.data?.id) {
      openTables.push({
        viewId: view.id,
        title: view.props?.title ?? view.id,
        id: view.bindings.data.id,
        version: view.bindings.data.version,
      });
    } else if (view.component === 'rho.scatter' && view.bindings?.data?.id) {
      openScatters.push({
        viewId: view.id,
        title: view.props?.title ?? view.id,
        id: view.bindings.data.id,
        version: view.bindings.data.version,
        x: view.props?.x ?? null,
        y: view.props?.y ?? null,
      });
    } else if (view.component === 'rho.media' && view.bindings?.data?.id) {
      openMedia.push({
        viewId: view.id,
        title: view.props?.title ?? view.id,
        id: view.bindings.data.id,
        version: view.bindings.data.version,
      });
    }
  }

  let resources = [];
  try {
    const snap = await context.call('observation.snapshot', {});
    const rawResources = Array.isArray(snap?.resources) ? snap.resources : [];
    resources = rawResources.map((r) => ({
      id: r.id,
      version: r.version,
      kind: r.kind,
      path: r.path,
      bytes: r.bytes,
      numericColumns: extractRegisteredNumericColumns(r),
      keyColumn: r.format?.key?.column ?? null,
    }));
  } catch {
    resources = [];
  }

  const byId = new Map(resources.map((r) => [r.id, r]));
  for (const t of openTables) {
    const res = byId.get(t.id);
    if (res) {
      t.path = res.path;
      t.numericColumns = res.numericColumns;
      t.keyColumn = res.keyColumn;
    }
  }

  // Read live table/chart selections on shared linked channels (canonical linked:<id:40>@<ver:40>)
  const selections = [];
  const checkedChannels = new Set();
  for (const ref of [...openTables, ...openScatters]) {
    const channelId = linkedSelectionScopeId(ref.id, ref.version);
    if (checkedChannels.has(channelId)) continue;
    checkedChannels.add(channelId);
    try {
      const sel = await context.call('interaction.selection.read', {
        scope: { kind: 'shared', id: channelId },
      });
      if (sel?.selection?.entities?.length) {
        selections.push({
          scope: channelId,
          resource: sel.selection.resource,
          path: byId.get(ref.id)?.path ?? ref.title,
          entities: sel.selection.entities,
        });
      }
    } catch {
      // selection scope empty or unavailable
    }
  }

  // Fallback: read caller scope selection if no shared linked selection was found
  if (!selections.length) {
    try {
      const callerSel = await context.call('interaction.selection.read', { scope: { kind: 'caller' } });
      if (callerSel?.selection?.entities?.length) {
        selections.push({
          scope: 'caller',
          resource: callerSel.selection.resource,
          path: byId.get(callerSel.selection.resource?.id)?.path ?? null,
          entities: callerSel.selection.entities,
        });
      }
    } catch {
      // optional
    }
  }

  let openNotes = [];
  try {
    const listed = await context.call('annotation.list', {});
    const items = Array.isArray(listed) ? listed : (listed?.annotations ?? listed?.items ?? []);
    openNotes = items
      .filter((a) => !a.status || a.status === 'open')
      .map((a) => ({
        id: a.annotationId ?? a.id,
        kind: a.kind ?? 'note',
        path: a.anchor?.path ?? a.anchor?.figure?.path ?? null,
        preview: String(a.messages?.[0]?.text ?? a.text ?? '').slice(0, 120),
      }));
  } catch {
    openNotes = [];
  }

  return {
    compositionId,
    compositionVersion: composition?.version ?? 0,
    editorDocuments,
    openTables,
    openMedia,
    openScatters,
    resources,
    selections,
    openNotes,
  };
}

function makeStableViewId(prefix, key) {
  const clean = String(key).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `${prefix}-${clean || 'view'}`;
}

export async function openOfficialViewInStudio(context, { compositionId = 'workspace', view, slot = 'artifact' }) {
  let current = null;
  try {
    current = await context.call('composition.read', { compositionId });
  } catch {
    current = null;
  }

  const existingNodes = Array.isArray(current?.nodes) ? current.nodes : [];
  const existingViews = existingNodes.filter((n) => n.kind === 'view');

  // Avoid duplicate views if the exact same component + document/resource binding is already open
  const matching = existingViews.find((v) => {
    if (v.component !== view.component) return false;
    if (view.component === 'rho.editor') {
      return v.bindings?.document?.documentId === view.bindings?.document?.documentId;
    }
    if (['rho.table', 'rho.media', 'rho.scatter'].includes(view.component)) {
      const sameRes = v.bindings?.data?.id === view.bindings?.data?.id && v.bindings?.data?.version === view.bindings?.data?.version;
      if (!sameRes) return false;
      if (view.component === 'rho.scatter') {
        return v.props?.x === view.props?.x && v.props?.y === view.props?.y;
      }
      return true;
    }
    return false;
  });
  if (matching) {
    return { alreadyOpen: true, viewId: matching.id, compositionVersion: current.version };
  }

  // Ensure unique view id
  const usedIds = new Set(existingNodes.map((n) => n.id));
  let viewId = view.id;
  let seq = 2;
  while (usedIds.has(viewId)) viewId = `${view.id}-${seq++}`;
  const targetView = { ...view, id: viewId };

  const expectedVersion = current?.version ?? 0;
  const changeId = context.changeId(`studio:${viewId}`);

  // Case 1: Empty composition — initialize root tabs group with this view
  if (!existingNodes.length || !current?.rootId) {
    const applied = await context.call('composition.apply', {
      compositionId,
      expectedVersion,
      changeId,
      operations: [{
        op: 'replace',
        rootId: 'root',
        nodes: [
          { id: 'root', kind: 'group', presentation: { mode: 'tabs' }, children: [targetView.id] },
          targetView,
        ],
      }],
    });
    return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
  }

  // Case 2: Reuse a dedicated Studio cooperative group if present (colab-editors or colab-results)
  const preferredGroupId = slot === 'editor' ? 'colab-editors' : 'colab-results';
  const preferredGroup = existingNodes.find((n) => n.kind === 'group' && n.id === preferredGroupId);
  if (preferredGroup) {
    const applied = await context.call('composition.apply', {
      compositionId,
      expectedVersion,
      changeId,
      operations: [{
        op: 'insert',
        parentId: preferredGroup.id,
        index: preferredGroup.children.length,
        node: targetView,
      }],
    });
    return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
  }

  // Case 3: Current layout is a single root tabs group containing colab.runtime -> promote into a clean split layout while preserving every existing view!
  const rootNode = existingNodes.find((n) => n.id === current.rootId);
  const colabView = existingViews.find((v) => v.component === 'rho.extension.html' && v.props?.pluginId === 'colab.runtime');
  if (rootNode?.kind === 'group' && (!rootNode.presentation || rootNode.presentation.mode === 'tabs') && colabView && existingViews.every((v) => rootNode.children.includes(v.id))) {
    const otherViews = existingViews.filter((v) => v.id !== colabView.id);
    const editorIds = otherViews.filter((v) => v.component === 'rho.editor').map((v) => v.id);
    const resultIds = otherViews.filter((v) => v.component !== 'rho.editor').map((v) => v.id);
    if (slot === 'editor') editorIds.push(targetView.id);
    else resultIds.push(targetView.id);

    const nodes = [...existingViews, targetView];
    if (editorIds.length && resultIds.length) {
      nodes.push(
        { id: 'colab-editors', kind: 'group', presentation: { mode: 'tabs' }, children: editorIds },
        { id: 'colab-deck', kind: 'group', presentation: { mode: 'tabs' }, children: [colabView.id] },
        { id: 'colab-results', kind: 'group', presentation: { mode: 'tabs' }, children: resultIds },
        { id: 'colab-right', kind: 'group', presentation: { mode: 'split', axis: 'vertical', weights: [48, 52] }, children: ['colab-deck', 'colab-results'] },
        { id: 'colab-split', kind: 'group', presentation: { mode: 'split', axis: 'horizontal', weights: [48, 52] }, children: ['colab-editors', 'colab-right'] },
      );
      const applied = await context.call('composition.apply', {
        compositionId,
        expectedVersion,
        changeId,
        operations: [{ op: 'replace', rootId: 'colab-split', nodes }],
      });
      return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
    }

    const leftGroupId = slot === 'editor' ? 'colab-editors' : 'colab-results';
    const leftChildren = slot === 'editor' ? editorIds : resultIds;
    nodes.push(
      { id: leftGroupId, kind: 'group', presentation: { mode: 'tabs' }, children: leftChildren },
      { id: 'colab-deck', kind: 'group', presentation: { mode: 'tabs' }, children: [colabView.id] },
      { id: 'colab-split', kind: 'group', presentation: { mode: 'split', axis: 'horizontal', weights: [54, 46] }, children: [leftGroupId, 'colab-deck'] },
    );
    const applied = await context.call('composition.apply', {
      compositionId,
      expectedVersion,
      changeId,
      operations: [{ op: 'replace', rootId: 'colab-split', nodes }],
    });
    return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
  }

  // Case 3b: Existing horizontal [colab-editors, colab-deck] split -> split right column vertically into [colab-deck, colab-results]
  if (slot === 'artifact' && current.rootId === 'colab-split' && existingNodes.some((n) => n.id === 'colab-deck') && !existingNodes.some((n) => n.id === 'colab-results')) {
    const nextNodes = existingNodes.map((n) => {
      if (n.id === 'colab-split') {
        return { ...n, children: n.children.map((cid) => (cid === 'colab-deck' ? 'colab-right' : cid)) };
      }
      return n;
    });
    nextNodes.push(
      { id: 'colab-results', kind: 'group', presentation: { mode: 'tabs' }, children: [targetView.id] },
      { id: 'colab-right', kind: 'group', presentation: { mode: 'split', axis: 'vertical', weights: [48, 52] }, children: ['colab-deck', 'colab-results'] },
      targetView,
    );
    const applied = await context.call('composition.apply', {
      compositionId,
      expectedVersion,
      changeId,
      operations: [{ op: 'replace', rootId: 'colab-split', nodes: nextNodes }],
    });
    return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
  }

  // Case 4: Existing complex user split layout -> non-destructively insert into the first tabs group (or root) without altering user splits
  const tabsGroup = existingNodes.find((n) => n.kind === 'group' && (!n.presentation || n.presentation.mode === 'tabs')) || rootNode;
  const applied = await context.call('composition.apply', {
    compositionId,
    expectedVersion,
    changeId,
    operations: [{
      op: 'insert',
      parentId: tabsGroup.id,
      index: tabsGroup.children.length,
      node: targetView,
    }],
  });
  return { alreadyOpen: false, viewId: targetView.id, compositionVersion: applied.version, availability: applied.availability?.[targetView.id] };
}

export function buildOfficialViewNode({ target, document, resource, x, y, title }) {
  if (target === 'editor') {
    return {
      slot: 'editor',
      view: {
        id: makeStableViewId('editor', document.path),
        kind: 'view',
        component: 'rho.editor',
        version: '0.2.0',
        props: { title: title || path.basename(document.path) },
        bindings: { document: { kind: 'live-document', documentId: document.id } },
      },
    };
  }
  if (target === 'media') {
    return {
      slot: 'artifact',
      view: {
        id: makeStableViewId('media', resource.path),
        kind: 'view',
        component: 'rho.media',
        version: '0.2.0',
        props: { title: title || path.basename(resource.path) },
        bindings: { data: { id: resource.id, version: resource.version } },
      },
    };
  }
  if (target === 'table') {
    return {
      slot: 'artifact',
      view: {
        id: makeStableViewId('table', resource.path),
        kind: 'view',
        component: 'rho.table',
        version: '0.2.0',
        props: { title: title || path.basename(resource.path) },
        bindings: { data: { id: resource.id, version: resource.version } },
      },
    };
  }
  if (target === 'scatter') {
    return {
      slot: 'artifact',
      view: {
        id: makeStableViewId('scatter', `${resource.path}-${x}-${y}`),
        kind: 'view',
        component: 'rho.scatter',
        version: '0.2.0',
        props: { title: title || `${path.basename(resource.path)} (${x} vs ${y})`, x, y },
        bindings: { data: { id: resource.id, version: resource.version } },
      },
    };
  }
  throw new Error(`Unsupported Studio target: ${target}`);
}
