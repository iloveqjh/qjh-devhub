import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server.mjs';
import { applyAction, currentReleaseObservations } from '../src/core.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

test('project history keeps observed time, deployment, ordinary observations and provenance through backup', () => {
  const state = emptyState();
  const owner = (name, fields) => applyAction(state, name, fields, { name: 'owner' });
  const project = owner('project.create', { name: '合成账单归档' });
  const data = { projectId: project.id, environment: '合成账单环境', observedAt: '2025-01-02T12:00:00Z',
    outcome: 'published', runningVersion: '0.5.1', sourceRef: '合成归档回执 A', notes: '查到当日的运行版本。' };
  const save = (overrides = {}) => owner('release.observe', { ...data, ...overrides });
  const summary = () => currentReleaseObservations(state.releases)[0];
  assert.throws(() => save({ observedAt: '' }), /实际观察时间/);
  assert.throws(() => save({ sourceRef: ' ' }), /来源/);
  assert.throws(() => save({ candidateId: 'missing-candidate' }), /不存在/);
  assert.throws(() => applyAction(state, 'release.observe', data, { name: 'agent' }), /不可用/);
  assert.equal(state.releases.length, 0);
  const published = save();
  const ordinary = save({ observedAt: '2025-01-03T12:00:00Z', outcome: 'observed', notes: '仅记录账单查询耗时。', runningVersion: '' });
  const backfill = save({ observedAt: '2024-08-01T12:00:00Z', outcome: 'reverted', runningVersion: '0.4.0' });
  assert.deepEqual(summary().deployment.observationIds, [published.id]);
  assert.deepEqual(summary().observation.observationIds, [ordinary.id]);
  assert.equal(published.candidateId, null);
  assert.equal(published.candidateDigest, null);
  assert.equal(published.source, 'owner_historical_record');
  assert.deepEqual(state.candidates, []);
  assert.deepEqual(state.tasks, []);
  save({ outcome: 'observed', runningVersion: '', notes: '与发布同时发生的普通现象。' });
  assert.equal(summary().deployment.outcome, 'published');
  const conflicting = save({ runningVersion: '0.5.2' });
  assert.equal(summary().deployment.outcome, 'conflict');
  assert.deepEqual(summary().deployment.observationIds, [published.id, conflicting.id]);
  const rollback = save({ observedAt: '2025-01-04T12:00:00Z', outcome: 'reverted', runningVersion: '0.4.1' });
  assert.deepEqual(summary().deployment.observationIds, [rollback.id]);
  assert.equal(summary().deployment.outcome, 'reverted');
  assert.deepEqual(summary().observation.observationIds, [ordinary.id]);
  const other = owner('project.create', { name: '其他合成账单' });
  save({ projectId: other.id, runningVersion: 'other' });
  assert.equal(currentReleaseObservations(state.releases).length, 2);
  const backup = exportBackup(state);
  assert.equal(backup.schemaVersion, 7);
  const restored = emptyState();
  restoreBackup(restored, backup);
  assert.deepEqual(currentReleaseObservations(restored.releases)[0], summary());
  assert.deepEqual(restored.releases.find(row => row.id === backfill.id), backfill);
  assert.throws(() => restoreBackup(emptyState(), { ...backup, schemaVersion: 6 }), /历史发布观察/);
  for (const invalid of [{ sourceRef: '' }, { source: 'owner_observation' }, { candidateDigest: 'made-up' }, { observedAt: 'invalid' }]) {
    const bad = structuredClone(backup);
    Object.assign(bad.state.releases[0], invalid);
    bad.sha256 = digest({ state: bad.state, files: bad.files });
    assert.throws(() => restoreBackup(emptyState(), bad), /发布观察|candidateId/);
  }
});

test('the Owner routes keep synthetic release observations, candidate decisions and commercial history separate', async (t) => {
  const store = await createStore({ directory: 'memory://' });
  const host = '127.0.0.1:4274';
  const ownerCode = 'synthetic-release-business';
  const { app } = createApp({ store, port: 4274, ownerCode, runWorker: false });
  t.after(async () => {
    await app.close();
    await store.close();
  });
  const originHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: originHeaders, payload: { code: ownerCode } });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { ...originHeaders, cookie: login.headers['set-cookie'].split(';')[0] };
  async function request(method, url, payload, expected = 200) {
    const response = await app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  }
  const action = async (name, payload, expected) => (await request('POST', `/api/actions/${name}`, payload, expected)).result;
  const state = () => request('GET', '/api/state');

  const criteria = ['样本 S01 导入后应保留两条，合计 30 元'];
  const scope = '核对合成账单导入结果';
  const localEnvironment = 'windows-隔离-业务演练';
  const opportunity = await action('opportunity.create', { name: '合成演练商机', client: '合成演练客户' });
  const ready = await action('opportunity.update', { id: opportunity.id, expectedRevision: 1, status: 'ready', scope, criteria });
  const engagement = await action('engagement.start', {
    id: ready.id, expectedRevision: ready.revision, scope, criteria, confirmation: '合成确认来源', taskTitle: '合成演练 · 核对账单导入',
    developmentScope: { scope, criteria },
  });
  const task = (await state()).tasks.find((item) => item.engagementId === engagement.id);
  assert.ok(task);
  await action('task.confirm', {
    id: task.id, expectedRevision: 1,
    criterionRules: [{ criterion: criteria[0], source: 'owner_observation', environment: localEnvironment }],
  });

  async function createCandidate(marker, revision) {
    const handoff = await action('handoff.create', { taskId: task.id });
    assert.equal(handoff.revision, revision);
    const delivery = await action('delivery.submit', { projectId: engagement.projectId, taskId: task.id, handoffId: handoff.id,
      revision, inputDigest: handoff.inputDigest, reportId: `synthetic-build-${marker}`, summary: '合成 ZIP 引用，未运行正式发布。',
      artifact: { kind: 'build_digest', label: `Synthetic ZIP ${marker}`, sha256: marker.repeat(64) },
    });
    return { handoff, candidate: await action('candidate.create', { deliveryId: delivery.id }) };
  }

  const { handoff, candidate: first } = await createCandidate('a', 1);
  assert.equal(first.status, 'pending');
  assert.equal(first.gate.status, 'insufficient');
  const releasePayload = { candidateId: first.id, environment: localEnvironment, notes: '合成试跑，未切换正式实例。' };
  const grant = await action('grant.create', { handoffId: handoff.id });
  const notOwner = await app.inject({ method: 'POST', url: '/api/actions/release.observe',
    headers: { ...originHeaders, authorization: `Bearer ${grant.token}` }, payload: releasePayload,
  });
  assert.equal(notOwner.statusCode, 401);
  const observation = await action('release.observe', releasePayload);
  assert.equal(observation.outcome, 'observed');
  assert.equal(observation.source, 'owner_observation');
  assert.equal(observation.candidateDigest, first.digest);
  const foreign = await action('project.create', { name: '隔离项目' });
  await action('release.observe', { ...releasePayload, projectId: foreign.id }, 404);
  assert.equal((await state()).releases.length, 1);

  const customerResult = { id: engagement.id, type: 'acceptance', outcome: 'accepted', milestone: '合成批次 M1',
    notes: '模拟客户接受意见，用于演练记录。', externalActor: '合成角色', sourceRef: '合成演练记录 S01',
  };
  await action('engagement.observe', { ...customerResult, candidateId: first.id });
  let snapshot = await state();
  let commercial = snapshot.engagements.find((item) => item.id === engagement.id);
  assert.equal(commercial.summary.acceptance, 'pending');
  assert.equal(commercial.summary.milestones[0].acceptance, 'accepted');
  assert.equal(snapshot.candidates.find((item) => item.id === first.id).status, 'pending');
  assert.equal(snapshot.releaseSummary[0].outcome, 'observed');
  await action('candidate.decide', { id: first.id, decision: 'accept', reason: '客户摘要不能替代任务证据',
    expectedGateDigest: first.gate.digest }, 409);

  await action('evidence.add', { candidateId: first.id, criterion: criteria[0], result: 'pass',
    environment: localEnvironment, notes: '隔离演练中的人工观察，得到两条和 30 元。',
  });
  const checked = await action('candidate.verify', { id: first.id });
  const accepted = await action('candidate.decide', { id: first.id, decision: 'accept', reason: '负责人核对合成结果',
    expectedGateDigest: checked.gate.digest });
  assert.equal(accepted.status, 'accepted');
  assert.equal((await state()).releaseSummary[0].outcome, 'observed');

  await action('task.confirm', { id: task.id, expectedRevision: 1, description: '核对新的合成构建。' });
  const { candidate: second } = await createCandidate('b', 2);
  snapshot = await state();
  commercial = snapshot.engagements.find((item) => item.id === engagement.id);
  assert.equal(commercial.summary.milestones[0].acceptance, 'accepted');
  assert.equal(commercial.observations[0].candidateId, first.id);
  assert.equal(commercial.observations[0].candidateDigest, first.digest);
  assert.notEqual(second.digest, first.digest);
  assert.equal(second.status, 'pending');
  assert.equal(second.gate.status, 'insufficient');
  await action('engagement.observe', { ...customerResult, candidateId: first.id }, 409);

  const changed = await action('engagement.change', { id: engagement.id, expectedRevision: 1,
    scope: '加入另一种合成账单来源', criteria, confirmation: '合成变更确认', affectedTaskIds: [task.id],
  });
  assert.equal(changed.revision, 2);
  snapshot = await state();
  commercial = snapshot.engagements.find((item) => item.id === engagement.id);
  assert.equal(commercial.summary.acceptance, 'pending');
  assert.deepEqual(commercial.summary.milestones, []);
  assert.equal(commercial.observations.length, 1);
  assert.equal(commercial.observations[0].scopeRevision, 1);
  assert.equal(snapshot.releases.length, 1);
  assert.equal(snapshot.releases[0].candidateId, first.id);
  assert.ok(snapshot.releases.every(({ outcome }) => outcome === 'observed'));
  const legacy = await request('GET', '/api/backup');
  legacy.schemaVersion = 6;
  delete legacy.state.releases[0].runningVersion;
  const legacyClaim = { ...legacy.state.releases[0], id: 'source-less-legacy-release', outcome: 'published' };
  legacy.state.releases.push(legacyClaim);
  legacy.sha256 = digest({ state: legacy.state, files: legacy.files });
  const restored = emptyState();
  restoreBackup(restored, legacy);
  assert.equal(restored.releases[0].candidateId, first.id);
  const historical = currentReleaseObservations(restored.releases)[0];
  assert.equal(historical.observation.outcome, 'observed');
  assert.deepEqual(historical.deployment.observationIds, [legacyClaim.id]);
  assert.equal(restored.releases[1].sourceRef, '');
  assert.equal(restored.releases[1].runningVersion, undefined);
});
