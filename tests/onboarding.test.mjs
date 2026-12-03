import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction } from '../src/core.mjs';
import { deliveryDraftSuggestion } from '../src/intake-draft.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

const host = '127.0.0.1:4180';
const browserHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
const lessonKind = 'devhub-onboarding-bills-v1';

async function workbench(t, { demoMode = false } = {}) {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'synthetic-onboarding', runWorker: false, demoMode });
  t.after(async () => { await app.close(); await store.close(); });
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: browserHeaders, payload: { code: 'synthetic-onboarding' } });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { ...browserHeaders, cookie: login.headers['set-cookie'].split(';')[0] };
  async function send(action, payload, expected = 200, requestHeaders = headers) {
    const response = await app.inject({ method: 'POST', url: `/api/actions/${action}`, headers: requestHeaders, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  }
  return { send, store, app, headers };
}

test('delivery intake preserves the raw request, needs an owner to choose a project, and only creates a draft', async (t) => {
  const { send, store } = await workbench(t);
  const source = '  校园的旧课和打印旧单都出现了。\n先别部署。  ';
  const { result: captured, state } = await send('onboarding.captureRequest', { request: source });
  assert.equal(captured.notes, source);
  assert.equal(state.tasks.length, 0);
  assert.equal(state.handoffs.length, 0);
  const { result: first } = await send('project.create', { name: '合成校园', structureMode: 'modular' });
  const { result: other } = await send('project.create', { name: '合成打印' });
  const route = { id: captured.id, expectedRevision: 1, title: '只核对课表旧课', criteria: ['新课仅保留一条'] };
  await send('onboarding.routeRequest', route, 404);
  assert.equal((await store.read()).ideas[0].status, 'inbox');
  const { result } = await send('onboarding.routeRequest', { ...route, projectId: first.id });
  await send('onboarding.routeRequest', { ...route, projectId: other.id }, 409);
  const fixed = await store.read();
  assert.equal(fixed.tasks.length, 1);
  assert.equal(fixed.tasks[0].status, 'inbox');
  assert.equal(fixed.tasks[0].description, '');
  assert.equal(fixed.tasks[0].ideaId, captured.id);
  assert.equal(fixed.ideas[0].routedTaskId, result.taskId);
  assert.equal(fixed.handoffs.length, 0);
  assert.equal(fixed.grants.length, 0);
  const restored = emptyState();
  restoreBackup(restored, exportBackup(fixed));
  assert.equal(restored.ideas[0].notes, source);
  assert.equal(restored.tasks[0].projectId, first.id);
});

test('a complete simple task can prepare its first handoff in one owner action', async (t) => {
  const { send, store } = await workbench(t);
  const { result: project } = await send('project.create', { name: '合成简易项目' });
  const { result: modular } = await send('project.create', { name: '合成功能项目', structureMode: 'modular' });
  const fields = { projectId: project.id, title: '只统计未读通知', criteria: ['有两条未读'] };
  await send('task.create', { ...fields, criteria: [], prepareHandoff: true }, 400);
  await send('task.create', { ...fields, projectId: modular.id, prepareHandoff: true }, 409);
  assert.equal((await store.read()).tasks.length, 0);
  const { result: draft } = await send('task.create', fields);
  assert.equal(draft.status, 'inbox');
  const { result: prepared } = await send('task.create', { ...fields, prepareHandoff: true });
  const saved = await store.read();
  assert.equal(prepared.status, 'handed_off');
  assert.equal(saved.handoffs.length, 1);
  assert.equal(saved.handoffs[0].taskId, prepared.id);
  assert.equal(saved.handoffs[0].revision, prepared.revision);
  assert.deepEqual(saved.handoffs[0].criteria, fields.criteria);
  assert.equal(saved.grants.length + saved.codexRuns.length, 0);
});

test('intake prefills only literal fields for a uniquely named project and a specific feature', () => {
  const projects = [
    { id: 'campus', name: '青山校园', structureMode: 'modular' },
    { id: 'trial', name: '青山校园测试', structureMode: 'modular' },
    { id: 'printing', name: '打印工作台' },
    { id: 'old', name: '旧校务', activity: 'archived' },
  ];
  const features = [
    { id: 'timetable', projectId: 'trial', name: '课表', kind: 'module' },
    { id: 'change', projectId: 'trial', parentId: 'timetable', name: '课表改期', kind: 'feature' },
    { id: 'print', projectId: 'printing', name: '课表改期', kind: 'feature' },
    { id: 'import', projectId: 'trial', parentId: 'timetable', name: '课表导入', kind: 'feature' },
  ];
  const request = '青山校园测试的课表改期还有旧课。\n范围：只改本地课表\n验收：旧课不再显示\n验收标准：当前课只出现一次';
  assert.deepEqual(deliveryDraftSuggestion(request, projects, features), {
    projectId: 'trial', featureId: 'change', title: '青山校园测试的课表改期还有旧课。',
    scope: '只改本地课表', criteria: ['旧课不再显示', '当前课只出现一次'],
  });
  assert.deepEqual(deliveryDraftSuggestion('青山校园测试和青山校园都还有旧课', projects, features), {});
  assert.deepEqual(deliveryDraftSuggestion('旧校务课表出错', projects, features), {});
  assert.deepEqual(deliveryDraftSuggestion('那个又出问题了，先处理掉', projects, features), {});
  assert.deepEqual(deliveryDraftSuggestion('青山校园测试的课表都要看看。', projects, features), { projectId: 'trial' });
  assert.deepEqual(deliveryDraftSuggestion('青山校园测试：课表改期与课表导入都出错', projects, features), { projectId: 'trial' });
  assert.deepEqual(deliveryDraftSuggestion(request, projects, [...features, { ...features[1], id: 'other-leaf' }]), { projectId: 'trial' });
  assert.deepEqual(deliveryDraftSuggestion('打印工作台\n任务：检查积压\n范围：只查队列', projects, features), {
    projectId: 'printing', title: '检查积压', scope: '只查队列',
  });
});

test('an intake draft can be parked and restored without losing its source or merging feature boundaries', async (t) => {
  const { send, store } = await workbench(t);
  const source = '青山校园课表出错。另一项打印先不处理。';
  const { result: request } = await send('onboarding.captureRequest', { request: source });
  const { result: campus } = await send('project.create', { name: '青山校园', structureMode: 'modular' });
  const { result: other } = await send('project.create', { name: '打印工作台' });
  const { result: parent } = await send('feature.create', { projectId: campus.id, name: '课表', kind: 'module' });
  const { result: leaf } = await send('feature.create', { projectId: campus.id, parentId: parent.id, name: '课表改期', kind: 'feature' });
  const { result: foreign } = await send('feature.create', { projectId: other.id, name: '队列查询', kind: 'feature' });
  const base = { id: request.id, expectedRevision: request.revision, projectId: campus.id, featureId: leaf.id,
    title: '检查课表改期', scope: '只核对改期后的条目', criteria: ['只显示一条改期后的课'] };
  const { result: paused } = await send('onboarding.setRequestStatus', { id: request.id, expectedRevision: 1, status: 'paused' });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.notes, source);
  await send('onboarding.routeRequest', { ...base, expectedRevision: paused.revision }, 409);
  await send('onboarding.setRequestStatus', { id: request.id, expectedRevision: 1, status: 'inbox' }, 409);
  const { result: archived } = await send('onboarding.setRequestStatus', { id: request.id, expectedRevision: paused.revision, status: 'archived' });
  assert.equal(archived.status, 'archived');
  const { result: restored } = await send('onboarding.setRequestStatus', { id: request.id, expectedRevision: archived.revision, status: 'inbox' });
  const routed = { ...base, expectedRevision: restored.revision };
  await send('onboarding.routeRequest', { ...routed, featureId: foreign.id }, 404);
  await send('onboarding.routeRequest', { ...routed, featureId: parent.id }, 409);
  const { result, state } = await send('onboarding.routeRequest', routed);
  assert.equal(state.handoffs.length, 0);
  const task = state.tasks.find(item => item.id === result.taskId);
  assert.equal(task.featureId, leaf.id);
  assert.equal(task.workScope, base.scope);
  assert.equal(task.status, 'inbox');
  await send('onboarding.setRequestStatus', { id: request.id, expectedRevision: restored.revision + 1, status: 'paused' }, 409);
  const { result: handoff } = await send('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision });
  assert.deepEqual(handoff.workBoundary.featurePath, [parent.id, leaf.id]);
  assert.equal(handoff.workBoundary.workScope, base.scope);
  assert.doesNotMatch(JSON.stringify(handoff), /另一项打印/);
  const backupTarget = emptyState();
  restoreBackup(backupTarget, exportBackup(await store.read()));
  assert.equal(backupTarget.ideas.find(item => item.id === request.id).routedTaskId, result.taskId);
});

test('state polling skips the unchanged body, authenticates first and refreshes after a mutation', async (t) => {
  const { app, headers, send, store } = await workbench(t);
  const check = (requestHeaders = headers) => app.inject({ method: 'GET', url: '/api/state', headers: requestHeaders });
  const initial = await check();
  assert.equal(initial.statusCode, 200);
  const tag = initial.headers.etag;
  assert.match(tag, /^"workspace-/);
  await store.mutate(() => null);
  const conditional = { ...headers, 'if-none-match': tag };
  const unchanged = await check(conditional);
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.body, '');
  assert.equal(unchanged.headers['cache-control'], 'no-store');
  assert.equal((await check({ ...browserHeaders, 'if-none-match': tag })).statusCode, 401);
  await send('onboarding.captureRequest', { request: '有新需求' });
  const changed = await check(conditional);
  assert.equal(changed.statusCode, 200);
  assert.notEqual(changed.headers.etag, tag);
  assert.equal(changed.json().ideas[0].notes, '有新需求');
  assert.equal((await check({ ...headers, 'if-none-match': changed.headers.etag })).statusCode, 304);
});

test('confirming and preparing a draft uses the same owner transaction and preserves scope checks', async (t) => {
  const { send, store } = await workbench(t, { demoMode: true });
  const { result: project, state: initial } = await send('project.create', { name: '合成考勤', structureMode: 'modular' });
  assert.equal(initial.demoMode, true);
  assert.equal(Object.hasOwn(await store.read(), 'demoMode'), false);
  const { result: task } = await send('task.create', { projectId: project.id, title: '一张汇总表', criteria: ['排除空号'] });
  await send('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision }, 401, browserHeaders);
  await send('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision + 1 }, 409);
  await send('handoff.create', { taskId: task.id, confirmDraftRevision: task.revision }, 409);
  const blocked = await store.read();
  assert.equal(blocked.tasks[0].status, 'inbox');
  assert.equal(blocked.handoffs.length, 0);
  assert.equal(blocked.audit.some(item => item.action === 'task.confirm'), false);

  const { result: feature } = await send('feature.create', { projectId: project.id, kind: 'feature', name: '有效签到统计' });
  await send('task.setFeature', { id: task.id, expectedRevision: task.revision, featureId: feature.id, workScope: '仅汇总当前 CSV' });
  const updated = (await store.read()).tasks.find(item => item.id === task.id);
  const { result: handoff, state } = await send('handoff.create', { taskId: task.id, confirmDraftRevision: updated.revision });
  assert.equal(handoff.revision, updated.revision);
  assert.equal(handoff.workBoundary.workScope, '仅汇总当前 CSV');
  assert.deepEqual(handoff.criteria, ['排除空号']);
  assert.deepEqual(handoff.selectedContext, []);
  assert.equal(state.tasks[0].status, 'handed_off');
  assert.equal(state.grants.length, 0);
  assert.equal(state.deliveries.length, 0);
  assert.equal(state.handoffs.length, 1);
  await send('handoff.create', { taskId: task.id, confirmDraftRevision: updated.revision }, 409);

  await send('task.correct', {
    id: task.id, expectedRevision: updated.revision, previousHandoffId: handoff.id,
    direction: '输出汇总 CSV', workScope: '',
  }, 400);
  const corrected = await send('task.correct', {
    id: task.id, expectedRevision: updated.revision, previousHandoffId: handoff.id,
    direction: '输出汇总 CSV', workScope: '只写入新的汇总 CSV，保留输入',
  });
  assert.equal(corrected.result.handoff.revision, updated.revision + 1);
  assert.equal(corrected.result.handoff.workBoundary.workScope, '只写入新的汇总 CSV，保留输入');
  assert.equal(corrected.state.handoffs[0].workBoundary.workScope, '仅汇总当前 CSV');
  assert.equal(corrected.state.tasks[0].history.at(-1).workScope, '仅汇总当前 CSV');

  const { result: incomplete } = await send('task.create', { projectId: project.id, title: '待补充完成标准' });
  await send('handoff.create', { taskId: incomplete.id, confirmDraftRevision: incomplete.revision }, 400);
  assert.equal((await store.read()).tasks.find(item => item.id === incomplete.id).status, 'inbox');
});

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
  assert.equal(state.demoMode, false);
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
