import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { localHandoffInstructions, localHandoffProgress, manualHandoffInstructions } from '../web/src/handoff-view.js';
import { sortProjectActions, taskProgress } from '../web/src/workspace-view.js';
import { applyAction } from '../src/core.mjs';
import { emptyState } from '../src/store.mjs';

test('a correction can carry current rules and explicitly selected notes without dropping protected checks', () => {
  const state = emptyState();
  const act = (name, data) => applyAction(state, name, data, { name: 'owner' });
  const project = act('project.create', { name: '合成账单' });
  const required = '核对重复导入不新增记录';
  const rule = { criterion: required, source: 'owner_observation', environment: '本机', requiresAttachment: true };
  const initial = act('task.create', { projectId: project.id, title: '修正重复导入', description: '列表只显示文件名作为唯一字段。', criteria: [required, '只显示文件名'], criterionRules: [rule] });
  act('task.confirm', { id: initial.id, expectedRevision: 1 });
  const h1 = act('handoff.create', { taskId: initial.id });
  const shared = act('memory.add', { projectId: project.id, kind: 'decision', title: '去重依据', notes: '编号一致才去重', source: '本地合成决策', shareInHandoff: true });
  const update = (current, direction, fields = {}) => act('task.correct', { id: initial.id, expectedRevision: current.revision,
    previousHandoffId: current.id, direction, selectedMemoryIds: [shared.id], ...fields });
  const second = update(h1, '按账单编号去重。').handoff;
  const progress = act('delivery.submit', { projectId: project.id, taskId: initial.id, handoffId: second.id, revision: 2,
    inputDigest: second.inputDigest, reportId: 'prior-progress', summary: '合成进展：错误样例已准备' });
  const nextCriteria = [required, '只显示重复条数'];
  assert.throws(() => update(second, '更换显示列。', { criteria: ['只显示重复条数'] }), /专门的证据条件/);
  assert.throws(() => act('task.confirm', { id: initial.id, expectedRevision: 2, criteria: ['只显示重复条数'] }), /专门的证据条件/);
  const third = update(second, '按账单编号去重。已检查 CSV。现在只显示重复条数。', {
    criteria: nextCriteria, description: '列表仅显示重复条数。',
    progressDeliveryId: progress.id,
  }).handoff;
  assert.equal(third.revision, 3);
  assert.deepEqual(third.criterionRules, [rule]);
  assert.deepEqual(third.selectedContext.map(note => note.id), [shared.id]);
  const output = manualHandoffInstructions(third);
  assert.match(output, /按账单编号去重。已检查 CSV/);
  assert.match(output, /编号一致才去重/);
  assert.match(output, /上一轮回报（修订 2，供核对）\n合成进展：错误样例已准备/);
  assert.doesNotMatch(output, /只显示文件名/);
  assert.ok(second.criteria.includes('只显示文件名'));
  assert.match(second.description, /列表只显示文件名/);
  const fourth = update(third, third.correction.direction, { criterionRules: [] }).handoff;
  assert.throws(() => update(fourth, '错误引用', { progressDeliveryId: progress.id }), /当前交接的回报/);
  assert.equal(fourth.correction.priorProgress, undefined);
  assert.deepEqual(fourth.criterionRules, []);
  assert.deepEqual(fourth.criteria, nextCriteria);
  assert.equal(fourth.correction.direction, third.correction.direction);
});

test('the project follows the current feature handoff, correction, delivery and evidence', async () => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'workflow-test', runWorker: false });
  const host = '127.0.0.1:4180';
  const ownerHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };

  async function request(method, url, payload, expected = 200, headers = ownerHeaders) {
    const response = await app.inject({ method, url, headers, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json();
  }
  const action = async (name, payload, expected) =>
    (await request('POST', `/api/actions/${name}`, payload, expected)).result;
  const localConnection = async (handoff, at = Date.now()) => {
    const view = await request('GET', '/api/state');
    return localHandoffProgress(handoff, view.grants, view.audit, view.deliveries, at);
  };
  const agent = (method, handoff, token, route = '', payload, expected = 200) =>
    request(method, `/api/agent/projects/${handoff.projectId}/handoffs/${handoff.id}${route}`, payload,
      expected, { host, authorization: `Bearer ${token}` });

  try {
    const login = await app.inject({ method: 'POST', url: '/api/session', headers: ownerHeaders, payload: { code: 'workflow-test' } });
    assert.equal(login.statusCode, 200);
    ownerHeaders.cookie = login.headers['set-cookie'].split(';')[0];
    const project = await action('project.create', { name: '账单整理器', description: '避免重复记账' });
    const unrelated = await action('project.create', { name: '另一项目' });
    const component = await action('feature.create', { projectId: project.id, kind: 'component', name: '账单应用' });
    const feature = await action('feature.create', { projectId: project.id, parentId: component.id, kind: 'feature', name: 'CSV 重复检查' });
    const criterion = '同金额、不同编号的账单均保留';
    const task = await action('task.create', { projectId: project.id, title: '核对账单去重', criteria: [criterion] });
    await action('task.setFeature', { id: task.id, featureId: feature.id });
    const workflow = async () => (await request('GET', '/api/state')).workflow;
    const status = async () => (await workflow()).tasks.find((item) => item.taskId === task.id);
    assert.deepEqual((await status()).featureIds, [feature.id]);
    assert.equal((await status()).stage, 'draft');
    await action('task.confirm', { id: task.id, expectedRevision: 1 });
    const first = await action('handoff.create', { taskId: task.id });
    assert.deepEqual(await localConnection(first), { label: '未授权' });
    const firstGrant = await action('grant.create', { handoffId: first.id });
    const instructions = localHandoffInstructions(first, '4496', firstGrant.id);
    assert.match(instructions, new RegExp(`read ${project.id} ${first.id}`));
    assert.match(instructions, new RegExp(`check ${project.id} ${first.id}`));
    assert.match(instructions, /DEVHUB_PORT 应是 4496/);
    assert.match(instructions, new RegExp(`local-${firstGrant.id}`));
    assert.equal(instructions.includes(firstGrant.token), false);
    const beforeRead = await status();
    assert.equal(beforeRead.stage, 'waiting');
    assert.equal(beforeRead.observations.some((item) => item.kind === 'handoff_read'), false);
    assert.deepEqual(await localConnection(first), { label: '等待 AI 读取', active: true });
    await agent('GET', first, firstGrant.token);
    await agent('GET', first, firstGrant.token);
    assert.equal((await status()).observations.filter((item) => item.kind === 'handoff_read').length, 1);
    assert.equal(taskProgress(await status()).label, 'AI 已读取，等待回传');
    assert.deepEqual(await localConnection(first), { label: 'AI 已读取，等待回传', active: true });
    assert.deepEqual(await localConnection(first, Date.parse(firstGrant.expiresAt)), { label: '授权已失效' });
    const anotherGrant = await action('grant.create', { handoffId: first.id });
    assert.deepEqual(await localConnection(first), { label: 'AI 已读取，等待回传', active: true });
    assert.notEqual(localHandoffInstructions(first, '4496', anotherGrant.id), instructions);
    await action('grant.revoke', { id: anotherGrant.id });
    assert.deepEqual(await localConnection(first), { label: 'AI 已读取，等待回传', active: true });

    const reportFor = (handoff, reportId) => ({
      projectId: project.id, taskId: task.id, handoffId: handoff.id, revision: handoff.revision,
      inputDigest: handoff.inputDigest, reportId,
    });
    const wrong = { ...reportFor(first, 'direction-1'), approach: '按金额去重', reason: '假设金额是标识', nextAction: '先核对业务规则' };
    await agent('POST', first, firstGrant.token, '/direction', { ...wrong, projectId: unrelated.id }, 404);
    await agent('POST', first, firstGrant.token, '/direction', { ...wrong, source: 'owner' }, 400);
    const reported = await agent('POST', first, firstGrant.token, '/direction', wrong);
    const retry = await agent('POST', first, firstGrant.token, '/direction', wrong);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.directionId, reported.directionId);
    await agent('POST', first, firstGrant.token, '/direction', { ...wrong, approach: '不同内容' }, 409);
    const beforeCorrection = await status();
    assert.equal(beforeCorrection.latestDirection.approach, wrong.approach);
    assert.equal(beforeCorrection.latestDirection.source, 'agent');
    assert.equal(beforeCorrection.stage, 'waiting');
    assert.equal(taskProgress(beforeCorrection).label, '已收到 AI 进展说明');
    assert.equal(beforeCorrection.recent.filter((item) => item.kind === 'direction').length, 1);
    assert.equal(beforeCorrection.latestDirection.id, reported.directionId);

    const revised = await action('task.correct', { id: task.id, expectedRevision: 1, direction: '按账单编号去重', reason: criterion });
    assert.deepEqual(await localConnection(revised.handoff), { label: '未授权' });
    assert.equal(revised.task.revision, 2);
    assert.equal(revised.handoff.revision, 2);
    assert.equal(revised.handoff.correction.direction, '按账单编号去重');
    await action('task.correct', { id: task.id, expectedRevision: 1, direction: '旧页面提交' }, 409);
    await agent('POST', first, firstGrant.token, '/direction', wrong, 409);
    await agent('POST', first, firstGrant.token, '/deliveries', { ...reportFor(first, 'stale'), summary: '过期版本' }, 409);
    const corrected = await status();
    assert.equal(corrected.latestDirection, null);
    assert.equal(corrected.latestCorrection.fromRevision, 1);
    assert.equal(corrected.recent.some((item) => item.kind === 'direction' && item.revision === 1), true);
    const grant = await action('grant.create', { handoffId: revised.handoff.id });
    const resumed = await agent('GET', revised.handoff, grant.token);
    assert.equal(resumed.correction.direction, '按账单编号去重');
    const right = { ...reportFor(resumed, 'direction-2'), approach: '使用账单编号', reason: criterion, nextAction: '运行回归检查' };
    await agent('POST', resumed, grant.token, '/direction', right);
    const delivery = await agent('POST', resumed, grant.token, '/deliveries', {
      ...reportFor(resumed, 'delivery-2'), summary: 'AI 自报检查通过',
      artifact: { kind: 'git_commit', commit: 'a'.repeat(40) },
    });
    assert.equal((await status()).stage, 'reported');
    assert.deepEqual(await localConnection(resumed), { label: '已收到 AI 回传', deliveryId: delivery.deliveryId });
    const candidate = await action('candidate.create', { deliveryId: delivery.deliveryId });
    assert.equal((await status()).stage, 'missing_evidence');
    await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: '缺少证据' }, 409);
    await action('evidence.add', { candidateId: candidate.id, criterion, result: 'pass', notes: '已独立核对合成测试', environment: 'synthetic local' });
    const ready = await status();
    assert.equal(ready.stage, 'ready_for_review');
    await action('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: ready.gate.digest, reason: '证据满足' });
    assert.equal((await status()).stage, 'accepted');
    const final = (await workflow()).projects.find((item) => item.projectId === project.id);
    assert.equal(final.acceptedCount, 1);
    assert.equal(final.latestRelease, null);
    assert.equal((await workflow()).projects.find((item) => item.projectId === unrelated.id).recent.length, 0);
    const repeat = await agent('POST', resumed, grant.token, '/deliveries', {
      ...reportFor(resumed, 'delivery-2'), summary: 'AI 自报检查通过',
      artifact: { kind: 'git_commit', commit: 'a'.repeat(40) },
    });
    assert.equal(repeat.duplicate, true);
    await agent('POST', resumed, grant.token, '/deliveries', { ...reportFor(resumed, 'late'), summary: '晚到的新报告' }, 409);
    await action('candidate.decide', { id: candidate.id, decision: 'return', expectedGateDigest: ready.gate.digest, reason: '旧页面' }, 409);
    assert.equal((await status()).stage, 'accepted');

    await action('task.confirm', { id: task.id, expectedRevision: 2, description: '新修订改为核对退款' });
    const nextHandoff = await action('handoff.create', { taskId: task.id });
    assert.equal(nextHandoff.correction, undefined);
    const nextGrant = await action('grant.create', { handoffId: nextHandoff.id });
    await agent('GET', nextHandoff, nextGrant.token);
    const unread = await action('handoff.create', { taskId: task.id });
    const newSnapshot = await status();
    assert.equal(newSnapshot.handoffId, unread.id);
    assert.equal(newSnapshot.handoffRead, false);
    assert.equal(taskProgress(newSnapshot).group, 'action');
    assert.ok(newSnapshot.recent.some(event => event.kind === 'handoff_read'));
    assert.ok(newSnapshot.observations.every(event => event.kind !== 'handoff_read'));
    assert.equal((await agent('GET', nextHandoff, nextGrant.token, '', undefined, 409)).code, 'handoff_replaced');
    await action('grant.create', { handoffId: nextHandoff.id }, 409);
    const freshGrant = await action('grant.create', { handoffId: unread.id });
    const progressReport = { ...right, ...reportFor(unread, 'needs-owner'), decision: { question: '继续用本地夹具吗？', options: ['继续', '暂停'] } };
    const decisionRequest = await agent('POST', unread, freshGrant.token, '/direction', progressReport);
    await agent('POST', unread, freshGrant.token, '/direction', { ...progressReport, reportId: 'try-replace' }, 409);
    await agent('POST', unread, freshGrant.token, '/direction', { ...progressReport, reportId: 'update-work', decision: undefined });
    const waitingOwner = await status();
    assert.equal(waitingOwner.stage, 'owner_decision');
    assert.equal(waitingOwner.ownerDecision.id, decisionRequest.directionId);
    assert.equal(taskProgress(waitingOwner).label, '需要你决定');
    const scoped = await agent('GET', unread, freshGrant.token, '/owner-decisions');
    assert.equal(scoped.decisions[0].answer, null);
    await agent('GET', unread, nextGrant.token, '/owner-decisions', undefined, 409);
    await action('direction.answer', { id: decisionRequest.directionId, expectedRevision: 2, answer: '继续' }, 409);
    await action('direction.answer', { id: decisionRequest.directionId, expectedRevision: 3, answer: '继续' });
    const answerReplay = await action('direction.answer', { id: decisionRequest.directionId, expectedRevision: 3, answer: '继续' });
    assert.equal(answerReplay.duplicate, true);
    await action('direction.answer', { id: decisionRequest.directionId, expectedRevision: 3, answer: '暂停' }, 409);
    assert.equal((await status()).ownerDecision, null);
    assert.equal((await agent('GET', unread, freshGrant.token, '/owner-decisions')).decisions[0].answer.text, '继续');
    const pending = await agent('POST', unread, freshGrant.token, '/direction', { ...progressReport, reportId: 'another-question' });
    const replacement = await action('handoff.create', { taskId: task.id });
    assert.equal((await status()).ownerDecision, null);
    assert.notEqual(replacement.id, unread.id);
    await action('direction.answer', { id: pending.directionId, expectedRevision: 3, answer: '旧交接不能回答' }, 409);
  } finally {
    await app.close();
    await store.close();
  }
});

test('manual instructions preserve pinned locations and evidence conditions from this handoff', () => {
  const gitRef = 'c'.repeat(40);
  const copy = manualHandoffInstructions({
    id: 'synthetic', revision: 3, title: '检查导入', criteria: ['金额一致'],
    projectContext: { name: '账本', goal: '完成导入' },
    criterionRules: [{ criterion: '金额一致', source: 'owner_observation', environment: 'Edge', requiresAttachment: true }],
    correction: { revision: 2, direction: '过期纠偏' },
    featureContext: { totalCodeRefs: 2, codeRefs: [{ repository: 'ledger', path: 'src/import.mjs', lineStart: 12,
      lineEnd: 18, symbol: 'preview', gitRef, note: '预览入口' }] },
  });
  for (const value of ['ledger/src/import.mjs:12-18', gitRef, 'preview', '预览入口', '另有 1 个', '环境 Edge', '须附证据文件', 'build_digest']) assert.ok(copy.includes(value), value);
  assert.ok(!copy.includes('过期纠偏'));
});

test('an approved required action precedes unrelated tasks even when registered later', () => {
  const item = (id, planningRequired, stage) => ({
    id, view: { planningRequired, ownerDecision: stage === 'owner_decision' ? { question: '继续吗？' } : null }, progress: taskProgress({ stage }),
  });
  const entries = [
    item('future', undefined, 'ready_to_handoff'), item('optional', false, 'ready_to_handoff'),
    item('waiting', true, 'dependency_wait'), item('current', true, 'ready_to_handoff'), item('review', true, 'ready_for_review'),
    item('decision', false, 'owner_decision'),
  ];
  assert.deepEqual(sortProjectActions(entries).map(entry => entry.id), ['decision', 'review', 'current', 'optional', 'future']);
});
