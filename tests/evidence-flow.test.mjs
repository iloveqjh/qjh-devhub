import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createAttachmentStore } from '../src/attachments.mjs';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, restoreBackup } from '../src/store.mjs';

test('a normal development task accepts only matching evidence with intact private attachments', async () => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'devhub-evidence-test-'));
  const attachments = createAttachmentStore(join(root, 'source'));
  const store = await createStore({ directory: 'memory://' });
  const host = '127.0.0.1:4180';
  const { app } = createApp({ store, attachmentStore: attachments, ownerCode: 'synthetic-evidence-test', runWorker: false });
  const headers = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
  async function json(method, url, payload, expected = 200) {
    const response = await app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  }
  async function action(name, payload, expected = 200) {
    return (await json('POST', `/api/actions/${name}`, payload, expected)).result;
  }
  try {
    assert.deepEqual(await json('GET', '/healthz'), { app: 'devhub', status: 'ok' });
    const login = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: 'synthetic-evidence-test' } });
    headers.cookie = login.headers['set-cookie'].split(';')[0];
    const project = await action('project.create', { name: 'Synthetic receipts' });
    const alternate = await action('project.create', { name: 'Different project' });
    const attachCriterion = '账单去重';
    const baselineRef = 'a'.repeat(40);
    const task = await action('task.create', { projectId: project.id, title: 'Deduplicate rows', baselineRef, criteria: [attachCriterion],
      criterionRules: [{ criterion: attachCriterion, environment: 'windows-staging', source: 'owner_observation', requiresAttachment: true }] });
    await action('task.confirm', { id: task.id, expectedRevision: 1 });
    const past = new Date(Date.now() - 172_800_000).toISOString();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const note = await action('memory.add', { projectId: project.id, kind: 'decision', title: '账单决定', notes: 'Use synthetic sample.', source: 'Owner note', shareInHandoff: true, observedAt: past });
    const pastNote = await action('memory.add', { projectId: project.id, kind: 'note', title: 'older', notes: 'Old sample', source: 'Owner note', shareInHandoff: true, observedAt: past, validUntil: yesterday });
    const privateNote = await action('memory.add', { projectId: project.id, kind: 'note', title: 'private', notes: 'Keep in project', source: 'Owner note' });
    const unrelated = await action('memory.add', { projectId: alternate.id, kind: 'note', title: '账单他处', notes: 'Different scope', source: 'Owner note', shareInHandoff: true });
    assert.deepEqual((await json('GET', `/api/projects/${project.id}/memory?query=${encodeURIComponent('账单')}`)).map((item) => item.id), [note.id]);
    await action('handoff.create', { taskId: task.id, selectedMemoryIds: [privateNote.id] }, 404);
    await action('handoff.create', { taskId: task.id, selectedMemoryIds: [unrelated.id] }, 404);
    await action('handoff.create', { taskId: task.id, selectedMemoryIds: [pastNote.id] }, 409);
    const packageSnapshot = await action('handoff.create', { taskId: task.id, selectedMemoryIds: [note.id] });
    assert.equal(packageSnapshot.baselineRef, baselineRef);
    assert.deepEqual(packageSnapshot.selectedContext.map((entry) => entry.id), [note.id]);
    await action('memory.add', { projectId: project.id, kind: 'decision', title: note.title, notes: 'Use new synthetic sample.', source: 'Owner note', supersedesId: note.id });
    await action('handoff.create', { taskId: task.id, selectedMemoryIds: [note.id] }, 409);
    assert.equal((await store.read()).handoffs[0].selectedContext[0].notes, note.notes);

    const delivery = await action('delivery.submit', { handoffId: packageSnapshot.id, projectId: project.id, taskId: task.id,
      revision: 1, inputDigest: packageSnapshot.inputDigest, reportId: 'git-evidence-qa', summary: 'Verified file changes manually.',
      artifact: { kind: 'git_commit', commit: 'b'.repeat(40) } });
    const candidate = await action('candidate.create', { deliveryId: delivery.id });
    await action('evidence.add', { candidateId: candidate.id, criterion: attachCriterion, notes: '未填写实际环境', result: 'pass' }, 400);
    const priorWrong = await action('evidence.add', { candidateId: candidate.id, criterion: attachCriterion, notes: 'Browser check', environment: 'wrong-platform', result: 'pass' });
    assert.equal(priorWrong.observationOnly, true);
    // Older decisions already included this off-environment input in their stored digest.
    await store.mutate(state => { delete state.evidence.find(item => item.id === priorWrong.id).observationOnly; });
    const observation = await action('evidence.add', { candidateId: candidate.id, criterion: attachCriterion, notes: 'Browser check', environment: 'windows-staging', result: 'pass' });
    assert.equal((await store.read()).candidates[0].gate.status, 'insufficient');
    const text = 'synthetic check passed';
    const upload = await json('POST', `/api/evidence/${observation.id}/attachments`, { filename: '检查说明.txt', contentType: 'text/plain', base64: Buffer.from(text).toString('base64') }, 201);
    assert.equal(upload.state.candidates[0].gate.status, 'ready');
    const file = upload.result;
    const path = `/api/attachments/${file.id}`;
    assert.equal((await app.inject({ method: 'GET', url: path, headers: { host } })).statusCode, 401);
    const download = await app.inject({ method: 'GET', url: path, headers });
    assert.equal(download.body, text);
    assert.match(download.headers['content-disposition'], /attachment/);
    await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: upload.state.candidates[0].gate.digest, reason: 'Reviewed' });
    const supplementary = await action('evidence.add', { candidateId: candidate.id, criterion: attachCriterion, notes: 'Another platform', environment: 'wrong-platform', result: 'fail' });
    assert.equal(supplementary.observationOnly, true);
    const supplementaryFile = await json('POST', `/api/evidence/${supplementary.id}/attachments`, {
      filename: '附加观察.txt', contentType: 'text/plain', base64: Buffer.from('another platform').toString('base64'),
    }, 201);
    assert.equal(supplementaryFile.state.candidates[0].status, 'accepted');
    assert.equal(supplementaryFile.state.candidates[0].gate.digest, upload.state.candidates[0].gate.digest);
    assert.equal((await action('candidate.verify', { id: candidate.id })).status, 'accepted');

    const published = { candidateId: candidate.id, environment: 'staging', observedAt: yesterday, outcome: 'published', notes: 'Observed' };
    await action('release.observe', published, 400);
    await action('release.observe', { ...published, outcome: 'reverted' }, 400);
    await action('release.observe', { ...published, sourceRef: 'Synthetic staging receipt' });
    await action('release.observe', { candidateId: candidate.id, environment: 'staging', observedAt: past, outcome: 'reverted',
      notes: 'Older observation entered later', sourceRef: 'Earlier synthetic record' });
    assert.equal((await json('GET', '/api/state')).releaseSummary[0].outcome, 'published');
    await action('release.observe', { candidateId: candidate.id, environment: 'staging', observedAt: yesterday, outcome: 'reverted',
      notes: 'Conflicting source', sourceRef: 'Second synthetic record' });
    assert.equal((await json('GET', '/api/state')).releaseSummary[0].outcome, 'conflict');

    const backup = await json('GET', '/api/backup');
    assert.equal(backup.schemaVersion, 7);
    const state = emptyState();
    restoreBackup(state, backup);
    const destination = createAttachmentStore(join(root, 'restored'));
    await destination.importArchive(state.attachments[0], backup.files[0].base64);
    assert.equal((await destination.read(state.attachments[0])).toString(), text);
    await attachments.discard(file.id);
    const rechecked = await action('candidate.verify', { id: candidate.id });
    assert.equal(rechecked.gate.status, 'insufficient');
    assert.equal(rechecked.status, 'pending');
    await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: rechecked.gate.digest, reason: 'No longer valid' }, 409);
    await json('GET', '/api/backup', undefined, 409);
  } finally {
    await app.close();
    await store.close();
    if (dirname(root) === parent && root.startsWith(join(parent, 'devhub-evidence-test-'))) await rm(root, { recursive: true, force: true });
  }
});

test('previous released backup format still restores into an empty instance', () => {
  const { memory, attachments, features, codeLinks, directionReports, corrections, codexRuns, ...legacy } = emptyState();
  const state = emptyState();
  legacy.projects.push({ id: 'old-project', name: 'Prior project' });
  restoreBackup(state, { schemaVersion: 1, state: legacy, sha256: digest(legacy) });
  assert.equal(state.projects[0].id, 'old-project');
  assert.deepEqual(state.memory, []);
  assert.deepEqual(state.attachments, []);
});

test('changed in-scope observations reopen a decision and generic tasks retain a default environment', () => {
  const state = emptyState();
  const act = (name, payload) => applyAction(state, name, payload, { name: 'owner' });
  const project = act('project.create', { name: '合成候选' });
  const criterion = '核对测试成品';
  const task = act('task.create', { projectId: project.id, title: '合成任务', criteria: [criterion] });
  act('task.confirm', { id: task.id, expectedRevision: task.revision });
  const handoff = act('handoff.create', { taskId: task.id });
  const result = act('delivery.receive', { projectId: project.id, taskId: task.id, handoffId: handoff.id,
    revision: task.revision, inputDigest: handoff.inputDigest, reportId: 'synthetic-evidence-digest',
    summary: '合成交付', artifact: { kind: 'git_commit', commit: 'd'.repeat(40) } });
  const evidence = { candidateId: result.candidateId, criterion, notes: '合成观察' };
  assert.equal(act('evidence.add', { ...evidence, result: 'pass' }).environment, 'desktop-review');
  const candidate = state.candidates[0];
  act('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: '本机观察通过' });
  act('evidence.add', { ...evidence, result: 'fail', notes: '重新核对发现同一环境已失败。' });
  assert.equal(candidate.status, 'pending');
  assert.equal(task.status, 'delivered');
  assert.equal(candidate.gate.status, 'blocked');
  assert.equal(candidate.decisions.length, 1);
});
