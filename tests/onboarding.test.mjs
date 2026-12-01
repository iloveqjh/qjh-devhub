import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

const host = '127.0.0.1:4180';
const browserHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
const lessonKind = 'devhub-onboarding-bills-v1';

async function workbench(t) {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'synthetic-onboarding', runWorker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: browserHeaders, payload: { code: 'synthetic-onboarding' } });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { ...browserHeaders, cookie: login.headers['set-cookie'].split(';')[0] };
  async function send(action, payload, expected = 200, requestHeaders = headers) {
    const response = await app.inject({ method: 'POST', url: `/api/actions/${action}`, headers: requestHeaders, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  }
  return { send, store };
}

test('onboarding atomically starts an owner project and optional draft from plain fields', async (t) => {
  const { store, send } = await workbench(t);
  await send('onboarding.createProject', { name: '未授权', goal: '不可保存' }, 401, browserHeaders);
  await send('onboarding.createProject', { name: '无效项目', goal: '此项目不应写入', criterion: { description: '无效' } }, 400);
  await send('onboarding.createProject', { name: '无效项目', goal: '此项目不应写入', projectId: '未知' }, 400);
  assert.equal((await store.read()).projects.length, 0);
  const { result, state } = await send('onboarding.createProject', {
    name: ' 账单复盘 ', goal: ' 找到本周重复记录 ', taskTitle: ' 核对同金额账单 ', criterion: ' 不合并不同编号的账单 ',
  });
  const project = state.projects.find((item) => item.id === result.projectId);
  const task = state.tasks.find((item) => item.id === result.taskId);
  assert.equal(project.name, '账单复盘');
  assert.equal(project.description, '找到本周重复记录');
  assert.equal(task.projectId, project.id);
  assert.equal(task.title, '核对同金额账单');
  assert.deepEqual(task.criteria, ['不合并不同编号的账单']);
  assert.equal(task.status, 'inbox');
  assert.equal(state.workflow.tasks.find((item) => item.taskId === task.id).stage, 'draft');
  assert.equal(state.handoffs.length, 0);
  assert.equal(state.runs.length, 0);
  const empty = (await send('onboarding.createProject', { name: '更小的起点', goal: '先整理手头资料' })).result;
  assert.equal(empty.taskId, null);
});

test('new handoffs freeze the explicit project goal and feature path without sharing generic project notes', () => {
  const state = emptyState();
  const act = (action, input) => applyAction(state, action, input, { name: 'owner' });
  const { projectId, taskId } = act('onboarding.createProject', {
    name: '合成账单', goal: '按月找到重复账单', taskTitle: '导入 CSV', criterion: '保留不同编号',
  });
  const module = act('feature.create', { projectId, kind: 'module', name: '账单导入' });
  const feature = act('feature.create', { projectId, parentId: module.id, kind: 'feature', name: '重复项' });
  act('task.setFeature', { id: taskId, featureId: feature.id });
  act('task.confirm', { id: taskId, expectedRevision: state.tasks[0].revision });
  const handoff = act('handoff.create', { taskId });
  assert.deepEqual(handoff.projectContext, { name: '合成账单', goal: '按月找到重复账单' });
  assert.deepEqual(handoff.featureContext.path.map((item) => item.name), ['账单导入', '重复项']);
  assert.deepEqual(handoff.featureContext.codeRefs, []);
  const { inputDigest, ...envelope } = handoff;
  assert.equal(inputDigest, digest(envelope));

  const milestones = [{ title: '导入', tasks: [] }];
  act('project.plan.save', { projectId, expectedRevision: 0, goal: '验证月度汇总', inScope: '合成账单', outOfScope: '部署', milestones });
  assert.equal(act('handoff.create', { taskId }).projectContext.goal, '按月找到重复账单');
  act('project.plan.approve', { projectId, expectedRevision: 1 });
  const unplanned = act('handoff.create', { taskId });
  assert.equal(unplanned.projectContext.goal, '验证月度汇总');
  assert.equal(unplanned.planningContext, undefined);
  assert.deepEqual(handoff, { ...envelope, inputDigest });

  const privateProject = act('project.create', { name: '合成商务项目', description: '合成客户的私有备注' });
  const task = act('task.create', { projectId: privateProject.id, title: '准备回执', criteria: ['回执可读'] });
  act('task.confirm', { id: task.id, expectedRevision: task.revision });
  const privateHandoff = act('handoff.create', { taskId: task.id });
  assert.deepEqual(privateHandoff.projectContext, { name: '合成商务项目' });
  assert.doesNotMatch(JSON.stringify(privateHandoff), /私有备注/);
});

test('opening the example is idempotent and links a real plan, feature, and first exercise', async (t) => {
  const { store, send } = await workbench(t);
  const user = (await send('onboarding.createProject', { name: '合成示例 · 本地账单整理器', goal: '用户自建同名项目', taskTitle: '用户自己的任务' })).result;
  const [left, right] = await Promise.all([send('onboarding.openExample', {}), send('onboarding.openExample', {})]);
  const { projectId, featureId, taskId } = left.result;
  assert.deepEqual({ projectId, taskId, featureId }, { projectId: right.result.projectId, taskId: right.result.taskId, featureId: right.result.featureId });
  assert.deepEqual([left.result.reused, right.result.reused].sort(), [false, true]);
  assert.notEqual(projectId, user.projectId);
  const saved = await store.read();
  assert.equal(saved.projects.filter((project) => project.onboardingExample?.kind === lessonKind).length, 1);
  const project = saved.projects.find((item) => item.id === projectId);
  const task = saved.tasks.find((item) => item.id === taskId);
  const feature = saved.features.find((item) => item.id === featureId);
  const plan = right.state.workflow.projects.find((item) => item.projectId === projectId);
  assert.deepEqual(project.onboardingExample, { kind: lessonKind, featureId, taskId, revision: task.revision, codeMapSeeded: true });
  assert.equal(project.type, '合成示例');
  assert.equal(feature.projectId, projectId);
  assert.equal(saved.codeLinks.filter((link) => link.featureId === featureId && link.path === 'settings.json' && link.symbol === 'showHints').length, 1);
  assert.equal(task.featureId, featureId);
  assert.equal(plan.focusTaskId, taskId);
  assert.equal(plan.planning.requiredCount, 2);
  assert.equal(plan.planning.acceptedCount, 0);
  const following = plan.planning.milestones[0].tasks.find((item) => item.taskId !== taskId);
  assert.equal(following.stage, 'dependency_wait');
  assert.deepEqual(following.unmetDependencyIds, [taskId]);
  assert.equal(saved.runs.length, 0);
  assert.equal(saved.codexRuns.length, 0);
  const restored = emptyState();
  restoreBackup(restored, exportBackup(saved));
  assert.throws(() => applyAction(restored, 'onboarding.openExample', {}, { name: 'agent' }), { statusCode: 404 });
  assert.equal(applyAction(restored, 'onboarding.openExample', {}, { name: 'owner' }).projectId, projectId);
  const restoredProject = restored.projects.find((item) => item.id === projectId);
  const reference = restored.codeLinks.find((item) => item.featureId === featureId);
  const owner = { name: 'owner' };
  applyAction(restored, 'feature.unlinkCode', { id: reference.id, featureId }, owner);
  applyAction(restored, 'onboarding.openExample', {}, owner);
  assert.equal(restored.codeLinks.filter((item) => item.featureId === featureId).length, 0);
  delete restoredProject.onboardingExample.codeMapSeeded;
  assert.equal(applyAction(restored, 'onboarding.openExample', {}, owner).taskId, taskId);
  assert.equal(applyAction(restored, 'onboarding.openExample', {}, owner).taskId, taskId);
  assert.equal(restored.codeLinks.filter((item) => item.featureId === featureId && item.path === 'settings.json').length, 1);
});

test('only the marked lesson simulates one pending delivery and uses deterministic local evidence', async (t) => {
  const { store, send } = await workbench(t);
  const ordinary = (await send('onboarding.createProject', { name: '合成项目', goal: '自己的项目', taskTitle: '自己的工作' })).result;
  const example = await send('onboarding.openExample', {});
  const { projectId, taskId } = example.result;
  const successor = example.state.tasks.find((item) => item.projectId === projectId && item.id !== taskId);
  await send('onboarding.simulateExampleDelivery', { taskId: ordinary.taskId }, 404);
  await send('onboarding.simulateExampleDelivery', { taskId: successor.id }, 404);
  await send('onboarding.simulateExampleDelivery', { taskId, force: true }, 400);
  const handoff = (await send('handoff.create', { taskId })).result;
  const attempts = await Promise.all([send('onboarding.simulateExampleDelivery', { taskId }), send('onboarding.simulateExampleDelivery', { taskId })]);
  const { candidateId } = attempts[0].result;
  assert.deepEqual(attempts[0].result, attempts[1].result);
  const saved = await store.read();
  assert.equal(saved.handoffs.length, 1);
  assert.equal(saved.deliveries.length, 1);
  assert.equal(saved.deliveries[0].handoffId, handoff.id);
  assert.equal(saved.deliveries[0].source, 'onboarding_example');
  assert.match(saved.deliveries[0].summary, /模拟示例/);
  assert.equal(saved.candidates.length, 1);
  assert.equal(saved.candidates[0].status, 'pending');
  assert.equal(saved.candidates[0].gate.status, 'ready');
  assert.equal(saved.evidence.length, 2);
  assert(saved.evidence.every((item) => item.source === 'local_check' && item.environment === 'local-fixture'));
  assert.equal(saved.runs.length, 0);
  assert.equal(saved.codexRuns.length, 0);
  assert.equal(saved.releases.length, 0);
  const accepted = await send('candidate.decide', { id: candidateId, decision: 'accept', reason: '我看过两项合成检查', expectedGateDigest: saved.candidates[0].gate.digest });
  assert.equal(accepted.result.status, 'accepted');
  assert.equal(accepted.state.workflow.projects.find((item) => item.projectId === projectId).focusTaskId, successor.id);
  const replay = await send('onboarding.simulateExampleDelivery', { taskId });
  assert.equal(replay.result.candidateId, candidateId);
  assert.equal(replay.state.evidence.length, 2);
  await send('task.confirm', { id: taskId, expectedRevision: example.state.tasks.find((item) => item.id === taskId).revision });
  await send('onboarding.simulateExampleDelivery', { taskId }, 409);
});

test('a returned tutorial can be rehearsed again while preserving its original decision', async t => {
  const { send, store } = await workbench(t);
  const { result: { taskId } } = await send('onboarding.openExample', {});
  const { result: { candidateId }, state } = await send('onboarding.simulateExampleDelivery', { taskId, practice: true });
  const first = state.candidates.find(c => c.id === candidateId);
  assert.equal(first.gate.status, 'blocked');
  assert.deepEqual(first.gate.blocked, ['保留原有浅色主题']);
  assert.match(first.gate.checks.find(item => item.status === 'failed').reason, /实际是深色/);
  await send('candidate.decide', { id: first.id, decision: 'accept', reason: '忽略失败', expectedGateDigest: first.gate.digest }, 409);
  const decision = { id: first.id, decision: 'return', reason: '重走模拟演练', expectedGateDigest: first.gate.digest };
  await send('candidate.decide', decision);
  assert.equal((await send('candidate.decide', decision)).result.duplicate, true);
  await send('candidate.decide', { ...decision, decision: 'accept', reason: '另一个仍打开的页面' }, 409);
  const retry = { taskId, expectedRevision: first.revision };
  const { result, state: next } = await send('onboarding.retryExample', retry);
  assert.notEqual(result.candidateId, first.id);
  assert.equal(next.candidates.find(c => c.id === first.id).status, 'returned');
  assert.equal(next.candidates.find(c => c.id === first.id).decisions.length, 1);
  assert.equal(next.candidates.find(c => c.id === result.candidateId).status, 'pending');
  assert.equal(next.candidates.find(c => c.id === result.candidateId).gate.status, 'ready');
  await send('onboarding.retryExample', retry, 409);
  assert.equal((await store.read()).deliveries.length, 2);
});
