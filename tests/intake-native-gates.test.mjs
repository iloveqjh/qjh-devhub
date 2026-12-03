import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyAction, processIntakeReceipt, recoverInterruptedIntake, safeState } from '../src/core.mjs';
import {
  awaitingIntakeDispatches, claimIntakeDispatch, recordIntakeDispatch, recordIntakeRecovery, saveIntakeReceipt,
  validateIntakeBackup,
} from '../src/intake.mjs';
import { fixtureIntakeProfile } from './helpers/intake-fixture.mjs';
import { digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

function setup(profile = fixtureIntakeProfile) {
  const state = emptyState();
  const owner = { name: 'owner' };
  const project = applyAction(state, 'project.create', { name: '合成课表', type: '合成试验' }, owner);
  const config = { ...profile, projectId: project.id, controllerId: 'pilot-controller',
    targets: { controller: 'controller-session', executor: 'executor-session', reviewer: 'reviewer-session' } };
  const action = (name, data) => applyAction(state, name, data, owner, { intake: config });
  return { state, config, action };
}

const acknowledge = () => ({ acknowledged: true });
const candidateResult = () => ({ exited: true, scopeOk: true, summary: '合成课表候选',
  artifact: { kind: 'build_digest', label: '合成课表', sha256: digest('fixture candidate') } });
const passingReview = ({ payload }) => ({ independentlyReviewed: true, candidateDigest: payload.candidate.digest,
  checks: payload.criteria.map((criterion) => ({ criterion, status: 'pass', evidence: '合成复查证明' })) });

async function finishRole(state, config, role, result) {
  const dispatch = claimIntakeDispatch(state, config);
  assert.equal(dispatch.role, role);
  const saved = saveIntakeReceipt(state, config, dispatch.id,
    { id: dispatch.id, binding: dispatch.binding, result: result(dispatch) });
  await processIntakeReceipt(state, config, saved.id, {
    async saveAttachment({ base64, contentType, filename }) {
      const content = Buffer.from(base64, 'base64');
      return { id: randomUUID(), filename, contentType, size: content.length, sha256: digest(base64) };
    },
  });
  return saved;
}

async function interruptedExecution() {
  const { state, config, action } = setup();
  const request = action('intake.submit', { raw: '调课后旧课还在', projectId: config.projectId });
  await finishRole(state, config, 'controller', acknowledge);
  const dispatch = claimIntakeDispatch(state, config);
  assert.equal(dispatch.role, 'executor');
  const turnId = 'original-interrupted-turn';
  recordIntakeDispatch(state, config, dispatch.id, { status: 'unknown', externalRef: turnId });
  recordIntakeRecovery(state, config, dispatch.id, 'uncertain');
  const newTargets = { ...config.targets, executor: 'replacement-executor', reviewer: 'independent-replacement-reviewer' };
  const proof = { threadId: config.targets.executor, historyStatus: 'interrupted', processTreeExited: true,
    archivedSha256: digest('half-written source'), checkedAt: new Date().toISOString() };
  return { state, config, request, dispatch, data: { taskId: request.taskId, dispatchId: dispatch.id, turnId, newTargets, proof } };
}

test('trusted interruption recovery retains the task and requirement but enrolls an independent new attempt', async () => {
  const { state, config, request, dispatch, data } = await interruptedExecution();
  const prior = structuredClone(request.attempts[0]);
  const result = recoverInterruptedIntake(state, config, data);
  const freshConfig = { ...config, targets: data.newTargets };
  assert.equal(result.taskId, request.taskId);
  assert.equal(result.revision, prior.binding.revision + 1);
  assert.equal(result.requirementVersion, prior.binding.requirementVersion);
  assert.equal(request.retryCount, 0);
  assert.deepEqual(request.requirementHistory, []);
  assert.equal(state.tasks.length, 1);
  assert.equal(request.attempts.length, 2);
  assert.deepEqual(request.attempts[0], { ...prior, exited: true, interrupted: true });
  assert.equal(request.attempts[1].id, result.attemptId);
  assert.deepEqual(request.attempts[1].payload.criteria, prior.payload.criteria);
  assert.notEqual(request.attempts[1].binding.handoffId, prior.binding.handoffId);
  const original = state.intakeDispatches.find((row) => row.id === dispatch.id);
  assert.equal(original.status, 'interrupted');
  assert.equal(original.exitVerified, true);
  assert.equal(original.externalRef, data.turnId);
  assert.equal(original.sendCount, 1);
  assert.equal(state.intakeReceipts.length, 1); // Original controller acknowledgement only.
  assert.equal(state.candidates.length, 0);
  assert.deepEqual(awaitingIntakeDispatches(state, config), []);
  assert.throws(() => recoverInterruptedIntake(state, config, data), { statusCode: 409 });
  assert.throws(() => applyAction(state, 'intake.recover', data, { name: 'owner' }, { intake: config }), { statusCode: 404 });

  const display = () => safeState(state, false, false, freshConfig).intake.items[0];
  assert.deepEqual(display().recoveries.map((event) => event.status), ['uncertain', 'exit_confirmed', 'attempt_reopened']);
  assert.equal(display().recoveries[2].archivedSha256, data.proof.archivedSha256);
  assert.equal(display().attempts[0].interrupted, true);
  assert.doesNotThrow(() => validateIntakeBackup(state));
  const tampered = structuredClone(state);
  tampered.intakeDispatches.find((row) => row.id === dispatch.id).interruption.replacementRevision++;
  assert.throws(() => validateIntakeBackup(tampered), /备份/);

  await finishRole(state, freshConfig, 'controller', acknowledge);
  const next = state.intakeDispatches.findLast((row) => row.role === 'executor');
  assert.equal(next.target, data.newTargets.executor);
  assert.equal(next.binding.attemptId, result.attemptId);
  await finishRole(state, freshConfig, 'executor', candidateResult);
  const reviewer = state.intakeDispatches.findLast((row) => row.role === 'reviewer');
  assert.equal(reviewer.target, data.newTargets.reviewer);
  await finishRole(state, freshConfig, 'reviewer', passingReview);
  await finishRole(state, freshConfig, 'controller', acknowledge);
  assert.equal(display().state, 'awaiting_acceptance');
  assert.equal(state.candidates.length, 1);
  assert.equal(state.candidates[0].revision, result.revision);
});

test('interruption recovery rejects an unverified exit, wrong binding, stale revision or competing writer', async () => {
  const { state, config, request, dispatch, data } = await interruptedExecution();
  for (const invalid of [
    { ...data, turnId: 'not-the-original-turn' },
    { ...data, proof: { ...data.proof, processTreeExited: false } },
    { ...data, proof: { ...data.proof, historyStatus: 'inProgress' } },
    { ...data, proof: { ...data.proof, archivedSha256: 'unknown' } },
    { ...data, newTargets: { ...data.newTargets, executor: config.targets.executor } },
  ]) {
    const before = structuredClone(state);
    assert.throws(() => recoverInterruptedIntake(state, config, invalid));
    assert.deepEqual(state, before);
  }
  const stale = structuredClone(state);
  stale.tasks.find((row) => row.id === request.taskId).handoffEpoch = 3;
  assert.throws(() => recoverInterruptedIntake(stale, config, data), { statusCode: 409 });
  const competing = structuredClone(state);
  competing.intakeDispatches.push({ ...dispatch, id: randomUUID(), status: 'sent' });
  assert.throws(() => recoverInterruptedIntake(competing, config, data), /活动派工/);
});

test('a task or project cannot hide an intake writer whose exit still needs proof', async () => {
  const { state, config, request, dispatch, data } = await interruptedExecution();
  const task = state.tasks.find((item) => item.id === request.taskId);
  const act = (action, fields) => applyAction(state, action, fields, { name: 'owner' });
  const projectChange = () => act('project.activity', { id: config.projectId, activity: 'archived', expectedManagementRevision: 0 });
  const taskChange = (activity) => act('task.activity', { id: task.id, activity, expectedRevision: task.revision, expectedManagementRevision: 0 });
  const original = state.intakeDispatches.find((item) => item.id === dispatch.id);

  for (const status of ['sending', 'sent', 'received', 'unknown']) {
    original.status = status;
    const previous = structuredClone(state);
    assert.throws(projectChange, { statusCode: 409, message: /尚未确认退出/ });
    assert.throws(() => taskChange('paused'), { statusCode: 409, message: /尚未确认退出/ });
    assert.throws(() => taskChange('archived'), { statusCode: 409, message: /尚未确认退出/ });
    assert.deepEqual(state, previous);
  }

  const unrelated = act('task.create', { projectId: config.projectId, title: '另一项合成任务' });
  assert.equal(act('task.activity', { id: unrelated.id, activity: 'paused', expectedRevision: unrelated.revision,
    expectedManagementRevision: 0 }).activity, 'paused');
  recoverInterruptedIntake(state, config, data);
  assert.equal(taskChange('paused').activity, 'paused');
  assert.equal(projectChange().activity, 'archived');
});

test('restored intake dispatches remain in history without locking the new instance', async () => {
  const { state, config, request, dispatch } = await interruptedExecution();
  const restored = emptyState();
  restoreBackup(restored, exportBackup(state));
  assert.equal(restored.intakeRequests[0].restored, true);
  assert.deepEqual(awaitingIntakeDispatches(restored, config), []);

  const act = (action, fields) => applyAction(restored, action, fields, { name: 'owner' }, { intake: config });
  const newRequest = act('intake.submit', { raw: '调课后旧课还在', projectId: config.projectId });
  assert.equal(newRequest.state, 'working');
  const original = restored.tasks.find((item) => item.id === request.taskId);
  assert.equal(act('task.activity', { id: original.id, activity: 'paused', expectedRevision: original.revision,
    expectedManagementRevision: 0 }).activity, 'paused');
  assert.equal(act('project.activity', { id: config.projectId, activity: 'archived',
    expectedManagementRevision: 0 }).activity, 'archived');
  assert.equal(restored.intakeDispatches.find((item) => item.id === dispatch.id).status, 'unknown');
});

test('a revised request shows the old writer lock until a correlated exit arrives', async () => {
  const { state, config, request, dispatch } = await interruptedExecution();
  const owner = { name: 'owner' };
  const raw = '调课后旧课还在，别动 B 班';
  const revise = () => applyAction(state, 'intake.revise', { id: request.id, raw }, owner, { intake: config });
  assert.equal(revise().state, 'draft');
  const view = safeState(state, false, false, config).intake.items[0];
  assert.equal(view.raw, raw);
  assert.equal(view.state, 'uncertain');
  assert.match(view.recoveryBlocker, /原执行者的退出回执/);
  assert.equal(claimIntakeDispatch(state, config), null);

  const receipt = saveIntakeReceipt(state, config, dispatch.id,
    { id: 'original-writer-exit', binding: dispatch.binding, result: { exited: true } });
  await processIntakeReceipt(state, config, receipt.id);
  assert.equal(receipt.status, 'stale');
  assert.equal(state.candidates.length, 0);
  const released = safeState(state, false, false, config).intake.items[0];
  assert.equal(released.state, 'draft');
  assert.match(released.reason, /原执行者已退出/);
  assert.equal(revise().state, 'working');
});

test('intake uses the registered sample goal, criteria, and review environment', async () => {
  const profile = {
    goal: '修正本地报表总计',
    scope: ['仅改合成报表计算'],
    criteria: ['同一条发票不会计入两次'],
    reviewEnvironment: 'synthetic-report-review',
    matchRequest: (raw) => raw === '报表合计不对',
  };
  const { state, config, action } = setup(profile);
  const request = action('intake.submit', { raw: '报表合计不对', projectId: config.projectId });
  await finishRole(state, config, 'controller', acknowledge);
  await finishRole(state, config, 'executor', candidateResult);
  await finishRole(state, config, 'reviewer', passingReview);
  await finishRole(state, config, 'controller', acknowledge);
  assert.equal(request.goal, profile.goal);
  assert.deepEqual(request.criteria, profile.criteria);
  assert.equal(request.state, 'awaiting_acceptance');
  assert.deepEqual(state.evidence.map((row) => row.environment), [profile.reviewEnvironment]);
});

test('native acceptance waits for controller acknowledgement and invalidates a candidate after pause and resume', async () => {
  const { state, config, action } = setup();
  const { taskId } = action('intake.submit', { raw: '调课后旧课还在', projectId: config.projectId });
  const task = state.tasks.find((item) => item.id === taskId);
  const workflow = () => safeState(state, false, false, config).workflow.tasks.find((item) => item.taskId === taskId);
  await finishRole(state, config, 'controller', acknowledge);
  await finishRole(state, config, 'executor', candidateResult);
  await finishRole(state, config, 'reviewer', passingReview);
  const { id, gate } = state.candidates[0];
  const accept = () => action('candidate.decide', { id, expectedGateDigest: gate.digest, decision: 'accept' });
  assert.equal(gate.status, 'ready');
  assert.equal(workflow().intakeAcceptance, false);
  assert.equal(workflow().stage, 'waiting');
  assert.throws(accept, { statusCode: 409 });

  await finishRole(state, config, 'controller', acknowledge);
  assert.equal(workflow().intakeAcceptance, true);
  assert.equal(workflow().stage, 'ready_for_review');
  const bouncedState = structuredClone(state);
  applyAction(bouncedState, 'candidate.decide',
    { id, decision: 'return', reason: '补充使用说明' }, { name: 'owner' });
  assert.equal(safeState(bouncedState, false, false, config).intake.items[0].state, 'returned');
  const replayState = structuredClone(state);
  const acceptCopy = () => applyAction(replayState, 'candidate.decide',
    { id, expectedGateDigest: gate.digest, decision: 'accept', reason: '验收合成候选' }, { name: 'owner' });
  assert.equal(acceptCopy().status, 'accepted');
  assert.equal(acceptCopy().duplicate, true);
  assert.equal(replayState.candidates[0].decisions.length, 1);

  const { revision } = task;
  action('task.activity', { id: taskId, activity: 'paused', expectedRevision: revision, expectedManagementRevision: 0 });
  action('task.activity', { id: taskId, activity: 'active', expectedRevision: revision, expectedManagementRevision: 1 });
  assert.equal(task.revision, revision);
  assert.equal(task.handoffEpoch, 1);
  assert.equal(task.currentCandidateId, id);
  assert.equal(workflow().intakeAcceptance, false);
  assert.equal(workflow().stage, 'waiting');
  assert.throws(accept, { statusCode: 409 });
});

test('native revisions, handoffs and write runs cannot bypass the registered controller', async () => {
  const { state, config, action } = setup();
  const draft = action('intake.submit', { raw: '讨论课表', projectId: config.projectId });
  assert.equal(draft.state, 'draft');
  assert.equal(draft.attempts.length, 0);
  const managedMessage = /已登记的项目主控/;
  for (const type of ['task.confirm', 'task.correct', 'task.rename', 'task.setFeature']) {
    assert.throws(() => action(type, { id: draft.taskId, expectedRevision: 1, criteria: ['暂拟的标准'] }), managedMessage);
  }
  assert.throws(() => action('handoff.create', { taskId: draft.taskId }), managedMessage);
  action('intake.revise', { id: draft.id, raw: '调课后旧课还在' });
  await finishRole(state, config, 'controller', acknowledge);
  const [handoff] = state.handoffs;
  const before = structuredClone(state);
  for (const [type, data] of [
    ['grant.create', { handoffId: handoff.id }],
    ['codex.start', { taskId: draft.taskId }],
    ['run.create', { taskId: draft.taskId, mode: 'fixture' }],
    ['task.correct', { id: draft.taskId }],
    ['task.setFeature', { id: draft.taskId }],
    ['delivery.receive', { taskId: draft.taskId, handoffId: handoff.id }],
    ['engagement.change', { affectedTaskIds: [draft.taskId] }],
  ]) assert.throws(() => action(type, data), managedMessage);
  assert.deepEqual(state, before);
  assert.equal(state.grants.length, 0);

  const alternate = action('task.create', { projectId: config.projectId, title: '其他合成任务', criteria: ['手动验收'] });
  action('task.confirm', { id: alternate.id, expectedRevision: alternate.revision });
  assert.throws(() => action('handoff.create', { taskId: alternate.id }), managedMessage);
  assert.throws(() => action('codex.start', { taskId: alternate.id }), managedMessage);
  const second = action('intake.submit', { raw: '调课后旧课还在', projectId: config.projectId });
  assert.equal(second.state, 'draft');
  assert.equal(second.attempts.length, 0);

  const regularProject = action('project.create', { name: '普通项目' });
  const normal = action('task.create', { projectId: regularProject.id, title: '普通任务', criteria: ['手动验收'] });
  action('task.confirm', { id: normal.id, expectedRevision: normal.revision });
  const normalHandoff = action('handoff.create', { taskId: normal.id });
  assert.ok(action('grant.create', { handoffId: normalHandoff.id }).id);
});

test('review pauses atomically at the native attachment count or size limit and retains its reply', async () => {
  const { state, config, action } = setup();
  action('intake.submit', { raw: '调课后旧课还在', projectId: config.projectId });
  await finishRole(state, config, 'controller', acknowledge);
  await finishRole(state, config, 'executor', candidateResult);
  const limits = [
    { count: 98, size: 1, reason: /附件数量已到上限/ },
    { count: 1, size: 25 * 1024 * 1024, reason: /25 MiB/ },
  ];
  for (const { count, size, reason } of limits) {
    const snapshot = structuredClone(state);
    snapshot.attachments = Array.from({ length: count }, () => ({ id: randomUUID(), size }));
    const reply = await finishRole(snapshot, config, 'reviewer', passingReview);
    assert.equal(reply.status, 'consumed');
    assert.equal(reply.result.checks.length, 5);
    const [request] = snapshot.intakeRequests;
    assert.equal(request.state, 'paused');
    assert.match(request.reason, reason);
    assert.equal(snapshot.evidence.length, 0);
    assert.equal(snapshot.attachments.length, count);
    assert.equal(claimIntakeDispatch(snapshot, config), null);
  }
});
