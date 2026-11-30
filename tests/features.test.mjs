import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';
import { previewFeatureImport } from '../src/features.mjs';
import { branchTaskCounts, codeMatches, parseCodeQuery } from '../web/src/code-map-view.js';

function fixture() {
  const state = emptyState();
  const action = (key, data) => applyAction(state, key, data, { name: 'owner' });
  const project = action('project.create', { name: 'Synthetic App' });
  const other = action('project.create', { name: 'Synthetic Different App' });
  const add = (kind, name, parentId) => action('feature.create', { projectId: project.id, kind, name, parentId });
  return { state, action, project, other, add };
}

test('functional hierarchy rejects stale or cross-project edits, invalid parents, cycles and excessive depth', () => {
  const { action, add, other } = fixture();
  const client = add('component', 'Web');
  const payments = add('module', '结算', client.id);
  const receipt = add('feature', '收据', payments.id);
  const details = add('feature', '明细', receipt.id);
  assert.throws(() => add('module', '无效', receipt.id), { statusCode: 409 });
  assert.throws(() => add('component', '无效', client.id), { statusCode: 409 });
  assert.throws(() => add('feature', '收据', payments.id), { statusCode: 409 });
  assert.throws(() => action('feature.update', { id: receipt.id, expectedRevision: 1, parentId: details.id }), /循环/);
  assert.throws(() => action('feature.create', { projectId: other.id, parentId: payments.id, kind: 'feature', name: '跳项目' }), { statusCode: 404 });
  let leaf = details;
  for (let index = 1; index <= 4; ++index) leaf = add('feature', `子功能 ${index}`, leaf.id);
  assert.throws(() => add('feature', '超深', leaf.id), /最多 8 层/);
  const independent = add('feature', '另一个顶层功能');
  assert.throws(() => action('feature.update', { id: receipt.id, expectedRevision: 1, parentId: leaf.id }), /循环|最多 8 层/);
  const updated = action('feature.update', { id: independent.id, expectedRevision: 1, name: '新名称' });
  assert.equal(updated.revision, 2);
  assert.throws(() => action('feature.update', { id: independent.id, expectedRevision: 1, name: '旧名称' }), { statusCode: 409 });
});

test('shared code links support repository, file, symbol and line ranges; handoff stays immutable', () => {
  const { action, add, other, project, state } = fixture();
  const base = add('component', '前端');
  const feature = add('feature', '导入账单', base.id);
  const review = add('feature', '检查账单', base.id);
  const otherTask = action('task.create', { projectId: other.id, title: 'Unrelated', criteria: ['Confirm scope'] });
  assert.throws(() => action('task.setFeature', { id: otherTask.id, featureId: feature.id }), { statusCode: 404 });
  const task = action('task.create', { projectId: project.id, title: 'Show import result', criteria: ['Correct count'] });
  action('task.setFeature', { id: task.id, featureId: feature.id });
  action('task.confirm', { id: task.id, expectedRevision: 1 });
  const source = { kind: 'core', repository: 'api', path: 'src\\csv.ts', symbol: 'parseImport', lineStart: 12, lineEnd: 24, gitRef: 'A'.repeat(40) };
  const first = action('feature.linkCode', { ...source, featureId: feature.id });
  action('feature.linkCode', { ...source, featureId: review.id });
  assert.equal(first.path, 'src/csv.ts');
  assert.equal(first.gitRef, 'a'.repeat(40));
  assert.equal(state.codeLinks.length, 2);
  assert.throws(() => action('feature.linkCode', { ...source, featureId: feature.id }), { statusCode: 409 });
  assert.throws(() => action('feature.linkCode', { ...source, featureId: feature.id, path: '..\\external.ts' }), { statusCode: 400 });
  assert.throws(() => action('feature.linkCode', { ...source, featureId: feature.id, path: 'C:\\external.ts' }), { statusCode: 400 });
  assert.throws(() => action('feature.linkCode', { ...source, featureId: feature.id, lineEnd: 1 }), { statusCode: 400 });
  const snapshot = action('handoff.create', { taskId: task.id });
  assert.deepEqual(snapshot.featureContext.path.map((item) => item.name), ['前端', '导入账单']);
  assert.equal(snapshot.featureContext.codeRefs[0].symbol, 'parseImport');
  const modified = action('feature.updateCode', { id: first.id, featureId: feature.id, expectedRevision: 1, lineEnd: 22 });
  assert.equal(modified.lineEnd, 22);
  assert.equal(snapshot.featureContext.codeRefs[0].lineEnd, 24);
  assert.throws(() => action('feature.updateCode', { id: first.id, featureId: feature.id, expectedRevision: 1, lineEnd: 20 }), { statusCode: 409 });
  assert.throws(() => action('feature.unlinkCode', { id: first.id, featureId: review.id }), { statusCode: 404 });
  action('feature.unlinkCode', { id: first.id, featureId: feature.id });
  assert.equal(snapshot.featureContext.codeRefs.length, 1);
  assert.equal(action('handoff.create', { taskId: task.id }).featureContext.codeRefs.length, 0);
});

test('manifest validates the complete graph, previews additions and imports atomically without duplicate entries', () => {
  const { action, add, project, state } = fixture();
  const manifest = { schemaVersion: 1, features: [
    { key: 'import', parentKey: 'csv', kind: 'feature', name: 'CSV 导入', code: [{ kind: 'page', path: 'web/import.vue' }] },
    { key: 'csv', kind: 'module', name: '文件处理' },
  ] };
  const input = { projectId: project.id, manifest };
  const old = previewFeatureImport(state, input);
  assert.equal(old.addedFeatures, 2);
  assert.equal(old.addedCodeLinks, 1);
  assert.equal(state.features.length, 0);
  add('feature', '相邻工作');
  assert.throws(() => action('feature.import', { ...input, previewDigest: old.previewDigest }), { statusCode: 409 });
  const preview = previewFeatureImport(state, input);
  action('feature.import', { ...input, previewDigest: preview.previewDigest });
  assert.equal(state.features.length, 3);
  assert.equal(state.codeLinks.length, 1);
  const auditCount = state.audit.length;
  assert.equal(action('feature.import', { ...input, previewDigest: preview.previewDigest }).addedFeatures, 0);
  assert.equal(state.audit.length, auditCount);
  assert.equal(state.features.find((item) => item.manifestKey === 'import').parentId, state.features.find((item) => item.manifestKey === 'csv').id);
  const badManifest = { schemaVersion: 1, features: [
    { key: 'first', parentKey: 'second', kind: 'feature', name: 'A' },
    { key: 'second', parentKey: 'first', kind: 'feature', name: 'B' },
  ] };
  assert.throws(() => previewFeatureImport(state, { projectId: project.id, manifest: badManifest }), /循环/);
  const recovered = emptyState();
  restoreBackup(recovered, exportBackup(state, []));
  assert.equal(recovered.features.length, 3);
  assert.equal(recovered.codeLinks[0].path, 'web/import.vue');
  const { directionReports, corrections, codexRuns, ...v3 } = exportBackup(state, []).state;
  const featureBackup = emptyState();
  restoreBackup(featureBackup, { schemaVersion: 3, state: v3, files: [], sha256: digest({ state: v3, files: [] }) });
  assert.equal(featureBackup.features.length, 3);
  assert.deepEqual(featureBackup.directionReports, []);
  assert.deepEqual(featureBackup.corrections, []);
  const { features, codeLinks, ...legacy } = v3;
  const legacyState = emptyState();
  restoreBackup(legacyState, { schemaVersion: 2, state: legacy, files: [], sha256: digest({ state: legacy, files: [] }) });
  assert.deepEqual(legacyState.features, []);
});

test('file search resolves copied line addresses, shared files, overlapping ranges and repository aliases', () => {
  const a = { repository: 'client', path: 'src/shared.mjs', symbol: 'loadTotals', lineStart: 10, lineEnd: 24 };
  const b = { ...a, repository: 'server', lineStart: 24, lineEnd: 30 };
  const unpinned = { ...a, lineStart: null, lineEnd: null };
  const matches = (q) => [a, b, unpinned].filter(link => codeMatches(link, parseCodeQuery(q)));
  assert.deepEqual(matches('loadTotals'), [a, b, unpinned]);
  assert.deepEqual(matches('src\\shared.mjs:10'), [a]);
  assert.deepEqual(matches('shared.mjs:24'), [a, b]);
  assert.deepEqual(matches('CLIENT · src/shared.mjs#L10-L24'), [a]);
  assert.deepEqual(matches('src/shared.mjs:25–28'), [b]);
  assert.deepEqual(matches('shared.mjs:31'), []);
  assert.deepEqual(matches('red.mjs:10'), []);
  assert.deepEqual(matches('src/shared.mjs:24–11'), []);
  const counts = branchTaskCounts(new Map([['root', { id: 'root' }], ['child', { id: 'child', parentId: 'root' }]]),
    [{ id: 'ok', featureId: 'child' }, { id: 'in-progress', featureId: 'root' }, { id: 'away', featureId: 'child', activity: 'archived' },
      { id: 'paused', featureId: 'child', activity: 'paused' }, { id: 'unassigned' }], new Map([['ok', { stage: 'accepted' }]]));
  assert.deepEqual(counts.get('child'), { tasks: 1, accepted: 1 });
  assert.deepEqual(counts.get('root'), { tasks: 2, accepted: 1 });
});

test('large multi-batch maps preview and commit over HTTP with a route-specific body budget', async () => {
  const { project, state } = fixture();
  const readStore = { read: async () => state, mutate: async (fn) => ({ result: await fn(state), state }) };
  const { app } = createApp({ store: readStore, ownerCode: 'large-map-synthetic', runWorker: false });
  const write = { host: '127.0.0.1:4180', origin: 'http://127.0.0.1:4180', 'x-devhub-request': '1' };
  const features = Array.from({ length: 100 }, (_, index) => ({ key: 'part-' + index, name: '模拟模块 ' + index, kind: 'module',
    description: '已在合成项目核对。'.repeat(100),
    code: Array.from({ length: 5 }, (_, i) => ({ kind: 'core', path: 'src/part-' + index + '/file' + i + '.mjs' })) }));
  const bulk = { projectId: project.id, manifest: { schemaVersion: 1, features } };
  try {
    const session = await app.inject({ method: 'POST', url: '/api/session', headers: write, payload: { code: 'large-map-synthetic' } });
    const headers = { ...write, cookie: session.headers['set-cookie'].split(';')[0] };
    const post = (action, payload) => app.inject({ method: 'POST', url: '/api/actions/' + action, headers, payload });
    assert.ok(Buffer.byteLength(JSON.stringify(bulk)) > 131_072);
    assert.equal((await post('project.create', bulk)).statusCode, 413);
    const denied = await app.inject({ method: 'POST', url: '/api/actions/feature.previewImport', headers: write, payload: bulk });
    assert.equal(denied.statusCode, 401);
    const preview = await post('feature.previewImport', bulk);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().result.addedCodeLinks, 500);
    const insert = await post('feature.import', { ...bulk, previewDigest: preview.json().result.previewDigest });
    assert.equal(insert.statusCode, 200, insert.statusCode === 200 ? '' : insert.body);
    const followup = { projectId: project.id, manifest: { schemaVersion: 1, features: [{ key: 'later', parentKey: 'part-99', name: '分批接入', kind: 'feature' }] } };
    const later = await post('feature.previewImport', followup);
    assert.equal(later.statusCode, 200, later.body);
    assert.equal((await post('feature.import', { ...followup, previewDigest: later.json().result.previewDigest })).statusCode, 200);
    assert.equal(state.features.length, 101);
    assert.equal(state.codeLinks.length, 500);
    assert.equal(state.features.at(-1).parentId, state.features[99].id);
    const replay = await post('feature.import', { ...bulk, previewDigest: preview.json().result.previewDigest });
    assert.equal(replay.json().result.duplicate, true);
    const duplicateKey = JSON.stringify(followup).replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1');
    for (const action of ['feature.previewImport', 'feature.import']) {
      const ambiguous = await app.inject({ method: 'POST', url: '/api/actions/' + action,
        headers: { ...headers, 'content-type': 'application/json' }, payload: duplicateKey });
      assert.equal(ambiguous.statusCode, 400, ambiguous.body);
      assert.match(ambiguous.json().error, /重复/);
    }
    state.projects[0].activity = 'archived';
    assert.equal((await post('feature.previewImport', followup)).statusCode, 409);
  } finally { await app.close(); }
});

test('server previews a bulk import as a read-only Owner action', async () => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'feature-map-synthetic', runWorker: false });
  const write = { host: '127.0.0.1:4180', origin: 'http://127.0.0.1:4180', 'x-devhub-request': '1' };
  try {
    const { result: project } = await store.mutate((state) => applyAction(state, 'project.create', { name: 'Feature-map QA' }, { name: 'owner' }));
    const code = await app.inject({ method: 'POST', url: '/api/session', headers: write, payload: { code: 'feature-map-synthetic' } });
    const headers = { ...write, cookie: code.headers['set-cookie'].split(';')[0] };
    const manifest = { schemaVersion: 1, features: [{ key: 'web', kind: 'component', name: 'Web' }] };
    const payload = { projectId: project.id, manifest };
    const noOwner = await app.inject({ method: 'POST', url: '/api/actions/feature.previewImport', headers: write, payload });
    assert.equal(noOwner.statusCode, 401);
    const response = await app.inject({ method: 'POST', url: '/api/actions/feature.previewImport', headers, payload });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await store.read()).audit.length, 1);
    const actual = await app.inject({ method: 'POST', url: '/api/actions/feature.import', headers, payload: { ...payload, previewDigest: response.json().result.previewDigest } });
    assert.equal(actual.statusCode, 200, actual.body);
    assert.equal(actual.json().state.features[0].name, 'Web');
  } finally { await app.close(); await store.close(); }
});
