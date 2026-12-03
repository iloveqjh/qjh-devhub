import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction, attachEvidence, safeState } from '../src/core.mjs';
import { agentDiagnosisView } from '../src/diagnosis.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

const inactiveView = { active: false, reports: [], evidence: [], decisions: [] };
const requestScope = (handoff) => ({ projectId: handoff.projectId, taskId: handoff.taskId, handoffId: handoff.id,
  revision: handoff.revision, inputDigest: handoff.inputDigest });
const toggleBody = (handoff, enabled, expectedRoundId = null) => ({ taskId: handoff.taskId, handoffId: handoff.id,
  expectedRevision: handoff.revision, expectedRoundId, enabled });
const reportBody = (handoff, reportId, diagnosis) => ({ ...requestScope(handoff), reportId, approach: '复核合成文件',
  reason: '核对实际收据', nextAction: '补充一条失败样例', ...(diagnosis && { diagnosis }) });

test('deep diagnosis binds opt-in, safe context and reports to the current handoff and round', async (t) => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'diagnosis-test', runWorker: false });
  t.after(async () => {
    await app.close();
    await store.close();
  });
  const host = '127.0.0.1:4180';
  const owner = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: owner, payload: { code: 'diagnosis-test' } });
  assert.equal(login.statusCode, 200);
  owner.cookie = login.headers['set-cookie'].split(';')[0];
  const api = async (method, url, headers, payload, expected = 200) => {
    const response = await app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  };
  const act = async (name, body, status) => {
    const response = await api('POST', `/api/actions/${name}`, owner, body, status);
    return response.result ?? response;
  };
  const agent = (handoff, grant, path, payload, status = 200) => api(payload ? 'POST' : 'GET',
    `/api/agent/projects/${handoff.projectId}/handoffs/${handoff.id}${path}`,
    { host, ...(grant && { authorization: `Bearer ${grant.token}` }) }, payload, status);
  const project = await act('project.create', { name: '合成部署' });
  async function makeHandoff(title) {
    const task = await act('task.create', { projectId: project.id, title, criteria: ['清单有三行'] });
    return act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  }
  const handoff = await makeHandoff('当前任务');
  const other = await makeHandoff('其他任务');
  const grant = await act('grant.create', { handoffId: handoff.id });
  const unrelatedGrant = await act('grant.create', { handoffId: other.id });
  const workflow = async () => (await api('GET', '/api/state', owner)).workflow.tasks.find(row => row.taskId === handoff.taskId);
  assert.equal((await workflow()).diagnosis, undefined);
  await agent(handoff, null, '/diagnosis', undefined, 401);
  await agent(handoff, unrelatedGrant, '/diagnosis', undefined, 404);
  assert.deepEqual(await agent(handoff, grant, '/diagnosis'), inactiveView);
  assert.equal((await workflow()).handoffRead, false);
  const earlyBody = reportBody(handoff, 'early', { roundId: 'missing', outcome: 'investigating' });
  assert.equal((await agent(handoff, grant, '/direction', earlyBody, 409)).code, 'diagnosis_round_stale');
  await act('task.diagnosis.set', { ...toggleBody(handoff, true), expectedRevision: 2 }, 409);
  await act('task.diagnosis.set', { ...toggleBody(other, true), taskId: handoff.taskId }, 404);
  await act('task.diagnosis.set', { ...toggleBody(handoff, true), evidence: [] }, 400);
  await api('POST', '/api/actions/task.diagnosis.set', { host, authorization: `Bearer ${grant.token}` }, toggleBody(handoff, true), 403);

  const first = await act('task.diagnosis.set', toggleBody(handoff, true));
  const context = await agent(handoff, grant, '/diagnosis');
  assert.deepEqual(context.round, { ...requestScope(handoff), id: first.id, openedAt: context.round.openedAt, closedAt: null });
  assert.deepEqual(context.evidence, []);
  assert.deepEqual((await store.read()).handoffs.find(row => row.id === handoff.id), handoff);
  const unconfirmed = reportBody(handoff, 'first-report', { roundId: first.id, outcome: 'resolved' });
  const receipt = await agent(handoff, grant, '/direction', unconfirmed);
  assert.equal(receipt.duplicate, false);
  const afterReport = await workflow();
  assert.equal(afterReport.label, '已准备交接');
  assert.equal(afterReport.handoffRead, false);
  assert.equal(afterReport.deliveryId, null);
  assert.equal(afterReport.candidateId, null);
  assert.deepEqual(afterReport.diagnosis.reports[0].diagnosis.evidence, []);
  assert.deepEqual(await agent(handoff, grant, '/direction', unconfirmed), { ...receipt, duplicate: true });
  assert.equal((await agent(handoff, grant, '/direction', { ...unconfirmed, reason: '另一份内容' }, 409)).code, 'report_id_conflict');
  assert.equal((await store.read()).audit.filter(row => row.action === 'direction.report' && row.target === receipt.directionId).length, 1);
  assert.equal((await store.read()).audit.filter(row => row.action === 'handoff.read').length, 0);

  await agent(handoff, grant, '');
  await agent(handoff, grant, '');
  const [{ id: readId, ...readDetails }] = (await agent(handoff, grant, '/diagnosis')).evidence;
  assert.deepEqual(readDetails, { kind: 'read', createdAt: readDetails.createdAt, status: 'recorded', source: 'devhub' });
  assert.equal((await store.read()).audit.filter(row => row.action === 'handoff.read').length, 1);
  const foreign = await agent(other, unrelatedGrant, '/deliveries', { ...requestScope(other), reportId: 'foreign', summary: '其他任务回传' });
  const cause = reportBody(handoff, 'question', { roundId: first.id, outcome: 'blocked', evidence: [{ kind: 'read', id: readId }] });
  const mixedEvidence = { ...cause, diagnosis: { ...cause.diagnosis, evidence: [{ kind: 'delivery', id: foreign.deliveryId }] } };
  assert.equal((await agent(handoff, grant, '/direction', mixedEvidence, 409)).code, 'diagnosis_evidence_mismatch');
  const question = await agent(handoff, grant, '/direction', { ...cause, decision: { question: '是否检查第二份样例？' } });
  assert.equal((await workflow()).ownerDecision.id, question.directionId);
  assert.equal((await agent(handoff, grant, '/diagnosis')).decisions[0].status, 'waiting');
  assert.equal((await act('task.diagnosis.set', toggleBody(handoff, false, 'stale'), 409)).code, 'diagnosis_round_stale');
  await act('task.diagnosis.set', toggleBody(handoff, false, first.id));
  assert.deepEqual(await agent(handoff, grant, '/diagnosis'), inactiveView);
  assert.equal((await workflow()).ownerDecision.id, question.directionId);
  assert.equal((await workflow()).diagnosis.history[0].decisions[0].status, 'waiting');
  assert.equal((await agent(handoff, grant, '/direction', unconfirmed, 409)).code, 'diagnosis_round_stale');

  const second = await act('task.diagnosis.set', toggleBody(handoff, true));
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await agent(handoff, grant, '/diagnosis')).reports, []);
  assert.deepEqual((await agent(handoff, grant, '/diagnosis')).evidence, []);
  assert.equal((await agent(handoff, grant, '/diagnosis')).decisions[0].id, question.directionId);
  assert.equal((await agent(handoff, grant, '/diagnosis')).decisions[0].status, 'waiting');
  assert.equal((await agent(handoff, grant, '/direction', { ...reportBody(handoff, 'new-question'),
    decision: { question: '是否暂停？' } }, 409)).code, 'owner_decision_pending');
  await act('direction.answer', { id: question.directionId, expectedRevision: handoff.revision, answer: '继续检查。' });
  assert.equal((await agent(handoff, grant, '/diagnosis')).decisions[0].status, 'answered');
  assert.equal((await agent(handoff, grant, '/owner-decisions')).decisions[0].status, 'answered');
  assert.equal((await workflow()).diagnosis.history[0].decisions[0].status, 'answered');
  assert.equal((await agent(handoff, grant, '/direction', cause, 409)).code, 'diagnosis_round_stale');
  const wrongRoundRead = { ...cause, diagnosis: { ...cause.diagnosis, roundId: second.id } };
  assert.equal((await agent(handoff, grant, '/direction', wrongRoundRead, 409)).code, 'diagnosis_evidence_mismatch');
  const ordinary = await agent(handoff, grant, '/direction', { ...reportBody(handoff, 'ordinary'),
    decision: { question: '是否需要人工核对？' } });
  assert.equal((await workflow()).latestDirection.id, ordinary.directionId);
  assert.equal((await agent(handoff, grant, '/diagnosis')).decisions[0].id, ordinary.directionId);
  const newer = await act('handoff.create', { taskId: handoff.taskId });
  assert.equal(newer.revision, handoff.revision);
  assert.equal((await agent(handoff, grant, '/diagnosis', undefined, 409)).code, 'handoff_replaced');
  assert.equal((await workflow()).diagnosis.active, false);
  assert.deepEqual((await workflow()).diagnosis.history.map(item => item.round.id), [second.id, first.id]);
  const backup = await api('GET', '/api/backup', owner);
  assert.equal(backup.schemaVersion, 9);
  const restored = emptyState();
  restoreBackup(restored, backup);
  const restoredTask = safeState(restored, false).workflow.tasks.find(row => row.taskId === handoff.taskId);
  assert.deepEqual(restoredTask.diagnosis, (await workflow()).diagnosis);
  assert.deepEqual(restored.grants, []);
  const tampered = structuredClone(backup);
  tampered.state.diagnosisRounds[0].inputDigest = 'f'.repeat(64);
  tampered.sha256 = digest({ state: tampered.state, files: tampered.files });
  assert.throws(() => restoreBackup(emptyState(), tampered), /深度排查轮次/);
});

test('deep diagnosis reuses same-handoff delivery and check receipts without acting on their conclusions', () => {
  const state = emptyState();
  const act = (name, body) => applyAction(state, name, body, { name: 'owner' });
  const project = act('project.create', { name: '合成候选' });
  const task = act('task.create', { projectId: project.id, title: '核对样例', criteria: ['清单有三行'] });
  const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  const enable = act('task.diagnosis.set', toggleBody(handoff, true));
  const prior = act('delivery.submit', { ...requestScope(handoff), reportId: 'old-sample', summary: '旧候选',
    artifact: { kind: 'build_digest', label: 'old.txt', sha256: 'b'.repeat(64) } });
  const priorCandidate = act('candidate.create', { deliveryId: prior.id });
  const priorCheck = act('evidence.add', { candidateId: priorCandidate.id, criterion: '清单有三行', result: 'pass', notes: '旧候选通过' });
  const delivery = act('delivery.submit', { ...requestScope(handoff), reportId: 'sample', summary: '待复查产物',
    artifact: { kind: 'build_digest', label: 'sample.txt', sha256: 'a'.repeat(64) } });
  const candidate = act('candidate.create', { deliveryId: delivery.id });
  const check = act('evidence.add', { candidateId: candidate.id, criterion: '清单有三行', result: 'pass', notes: '观察清单有三行' });
  const unlinked = act('evidence.add', { candidateId: candidate.id, criterion: '清单有三行', result: 'pass', notes: '再核对了一次' });
  const evidence = [{ kind: 'delivery', id: delivery.id }, { kind: 'check', id: check.id }];
  applyAction(state, 'direction.report', reportBody(handoff, 'resolved', { roundId: enable.id, outcome: 'resolved', evidence }),
    { name: 'agent', handoffId: handoff.id });
  const view = safeState(state, false).workflow.tasks[0];
  assert.equal(view.stage, 'ready_for_review');
  assert.equal(candidate.status, 'pending');
  assert.equal(state.releases.length, 0);
  assert.deepEqual(view.diagnosis.evidence.find(item => item.id === check.id), { ...evidence[1], createdAt: check.createdAt,
    status: 'passed', source: 'owner_observation', candidateId: candidate.id, relevance: 'supplemental' });
  assert.equal(view.diagnosis.evidence.find(item => item.id === unlinked.id).relevance, 'current');
  assert.equal(view.diagnosis.evidence.find(item => item.id === priorCheck.id).relevance, 'historical');
  act('candidate.decide', { id: candidate.id, decision: 'accept', reason: '负责人已校对', expectedGateDigest: candidate.gate.digest });
  const closed = safeState(state, false).workflow.tasks[0].diagnosis;
  assert.equal(closed.active, false);
  assert.ok(closed.history[0].evidence.some(item => item.id === unlinked.id));
  assert.equal(exportBackup(state).schemaVersion, 9);
});

test('a managed check can be referenced without changing the managed run or its stop requirement', () => {
  const state = emptyState();
  const act = (name, body, actor = 'owner') => applyAction(state, name, body, { name: actor }, { codexEnabled: true });
  const commit = 'a'.repeat(40);
  const project = act('project.create', { name: '受管合成工作区' });
  const task = act('task.create', { projectId: project.id, title: '核对合成复跑', criteria: ['测试通过'], baselineRef: commit });
  const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  const run = act('codex.start', { taskId: task.id, expectedRevision: handoff.revision });
  const { grant } = act('codex.claim', { id: run.id }, 'codex_worker');
  const round = act('task.diagnosis.set', toggleBody(handoff, true));
  const check = { checkId: 'managed-node-tests-v1', commit, status: 'failed', reason: '合成样例失败' };
  const runData = { id: run.id, attempt: run.attempt };
  act('codex.step', { ...runData, phase: 'verifying', checkResult: check }, 'codex_worker');
  const [checkReceipt] = run.checkResults;
  const snapshot = structuredClone(run);
  const evidence = [{ kind: 'check', id: checkReceipt.id }];
  applyAction(state, 'direction.report', reportBody(handoff, 'review', { roundId: round.id, outcome: 'resolved', evidence }),
    { name: 'agent', id: grant.id, handoffId: handoff.id });
  const view = safeState(state, false).workflow.tasks[0];
  assert.deepEqual(view.diagnosis.evidence[0], { ...evidence[0], createdAt: checkReceipt.createdAt, status: 'failed', source: 'local_codex_verifier',
    runId: run.id, relevance: 'supplemental' });
  assert.deepEqual(state.codexRuns[0], snapshot);
  assert.throws(() => act('task.activity', { id: task.id, activity: 'paused', expectedManagementRevision: 0,
    expectedRevision: task.revision }), /请先停止/);
  act('task.diagnosis.set', toggleBody(handoff, false, round.id));
  assert.deepEqual(state.codexRuns[0], snapshot);
  assert.equal(state.candidates.length, 0);
  assert.equal(state.releases.length, 0);
  act('codex.fail', { ...runData, reason: '合成样例运行失败' }, 'codex_worker');
  applyAction(state, 'codex.resume', { id: run.id }, { name: 'owner' }, {
    codexEnabled: true, stoppedVerified: true, verifiedAttempt: run.attempt, verifiedStatus: 'failed',
  });
  act('codex.claim', { id: run.id }, 'codex_worker');
  assert.equal(safeState(state, false).workflow.tasks[0].diagnosis.history[0].evidence[0].relevance, 'historical');
});

test('diagnosis follows the native gate after a required attachment fails verification', () => {
  const state = emptyState();
  const owner = { name: 'owner' };
  const act = (name, body, options) => applyAction(state, name, body, owner, options);
  const project = act('project.create', { name: '附件复核' });
  const criterion = '三行清单';
  const environment = 'staging';
  const task = act('task.create', { projectId: project.id, title: '检查清单', criteria: [criterion],
    criterionRules: [{ criterion, source: 'owner_observation', environment, requiresAttachment: true }] });
  const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  act('task.diagnosis.set', toggleBody(handoff, true));
  const delivery = act('delivery.submit', { ...requestScope(handoff), reportId: 'attached', summary: '提交合成文件',
    artifact: { kind: 'build_digest', label: 'sample.txt', sha256: 'a'.repeat(64) } });
  const candidate = act('candidate.create', { deliveryId: delivery.id });
  const check = act('evidence.add', { candidateId: candidate.id, criterion, environment, result: 'pass', notes: '清单有三行' });
  attachEvidence(state, check.id, { id: 'attachment-sample', filename: 'synthetic.txt', contentType: 'text/plain',
    size: 3, sha256: 'b'.repeat(64), createdAt: check.createdAt });
  assert.equal(agentDiagnosisView(state, task, handoff).evidence.find(item => item.id === check.id).relevance, 'current');

  const verified = act('candidate.verify', { id: candidate.id }, { verifiedAttachmentIds: new Set() });
  assert.equal(verified.gate.checks[0].status, 'not_run');
  const ownerEvidence = safeState(state, false).workflow.tasks[0].diagnosis.evidence;
  const agentEvidence = agentDiagnosisView(state, task, handoff).evidence;
  for (const entries of [ownerEvidence, agentEvidence]) {
    const receipt = entries.find(item => item.id === check.id);
    assert.equal(receipt.status, 'passed');
    assert.equal(receipt.relevance, 'supplemental');
  }
});

test('bounded diagnosis context keeps retained reports together with their evidence and pending decision', () => {
  const state = emptyState();
  const owner = { name: 'owner' };
  const act = (name, body) => applyAction(state, name, body, owner);
  const project = act('project.create', { name: '多轮交付' });
  const task = act('task.create', { projectId: project.id, title: '续接检查', criteria: ['核对记录'] });
  const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  const round = act('task.diagnosis.set', toggleBody(handoff, true));
  const agent = { name: 'agent', handoffId: handoff.id };
  const count = 12;
  for (let index = 0; index < 4; index++) {
    const evidence = Array.from({ length: count }, (_, offset) => {
      const delivery = act('delivery.submit', { ...requestScope(handoff), reportId: `delivery-${index}-${offset}`, summary: '合成回传' });
      return { kind: 'delivery', id: delivery.id };
    });
    const data = reportBody(handoff, `report-${index}`, { roundId: round.id, outcome: 'investigating', evidence });
    if (index === 3) data.decision = { question: '继续复查吗？' };
    applyAction(state, 'direction.report', data, agent);
  }
  for (let index = 0; index < 36; index++) {
    act('delivery.submit', { ...requestScope(handoff), reportId: `unreferenced-${index}`, summary: '后续合成回传' });
  }

  const response = agentDiagnosisView(state, task, handoff);
  assert.equal(response.decisions[0].status, 'waiting');
  assert.deepEqual(response.reports.map(item => item.reportId), ['report-3', 'report-2', 'report-1']);
  assert.equal(response.evidence.length, 36);
  const retained = new Set(response.evidence.map(item => `${item.kind}:${item.id}`));
  for (const report of response.reports) {
    assert.ok(report.diagnosis.evidence.every(item => retained.has(`${item.kind}:${item.id}`)));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 224 * 1024);
});

test('diagnosis context keeps recent reports and their references inside the UTF-8 byte budget', () => {
  const state = emptyState();
  const owner = { name: 'owner' };
  const act = (name, body) => applyAction(state, name, body, owner);
  const project = act('project.create', { name: '长回报' });
  const task = act('task.create', { projectId: project.id, title: '续接检查', criteria: ['核对记录'] });
  const handoff = act('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  const round = act('task.diagnosis.set', toggleBody(handoff, true));
  const agent = { name: 'agent', handoffId: handoff.id };
  for (let index = 0; index < 12; index++) {
    const delivery = act('delivery.submit', { ...requestScope(handoff), reportId: `delivery-${index}`, summary: '合成回传' });
    const report = applyAction(state, 'direction.report', {
      ...reportBody(handoff, `report-${index}`, { roundId: round.id, outcome: 'investigating',
        evidence: [{ kind: 'delivery', id: delivery.id }] }),
      approach: '验'.repeat(1200), reason: '据'.repeat(1200), nextAction: '查'.repeat(800),
      assumptions: Array(6).fill('项'.repeat(240)),
      decision: { question: '问'.repeat(500), options: Array(6).fill('选'.repeat(160)) },
    }, agent);
    if (index < 11) act('direction.answer', { id: report.id, expectedRevision: handoff.revision, answer: '答'.repeat(1200) });
  }

  const response = agentDiagnosisView(state, task, handoff);
  assert.equal(response.decisions.length, 12);
  assert.equal(response.decisions[0].status, 'waiting');
  assert.equal(response.reports[0].reportId, 'report-11');
  assert.ok(response.reports.length < 12);
  assert.ok(response.reports.every(report => response.evidence.some(item => item.id === report.diagnosis.evidence[0].id)));
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 224 * 1024);
});
