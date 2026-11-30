import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authorizeGrant, safeState } from '../src/core.mjs';
import { emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

function ledger() {
  const state = emptyState();
  const act = (name, data, options) => applyAction(state, name, data, { name: 'owner' }, options);
  const project = act('project.create', { name: '合成账单' });
  const task = act('task.create', { projectId: project.id, title: '核对流水' });
  const activity = (item, value) => act(item === project ? 'project.activity' : 'task.activity',
    { id: item.id, activity: value, expectedManagementRevision: item.managementRevision ?? 0, expectedRevision: item.revision });
  return { state, act, project, task, activity };
}

test('project rename and task title edits preserve snapshots and stale edits cannot overwrite history', () => {
  const { state, act, project, task } = ledger();
  act('project.rename', { id: project.id, name: '账单归类', expectedManagementRevision: 0 });
  assert.deepEqual(project.nameHistory.map(x => x.name), ['合成账单']);
  assert.throws(() => act('project.rename', { id: project.id, name: '旧页面', expectedManagementRevision: 0 }), /已更新/);
  act('task.rename', { id: task.id, expectedRevision: 1, title: '去重' });
  assert.equal(task.status, 'inbox');
  act('task.confirm', { id: task.id, expectedRevision: 2, title: '账单去重', criteria: ['保留不同流水'] });
  const handoff = act('handoff.create', { taskId: task.id });
  const token = act('grant.create', { handoffId: handoff.id }).token;
  act('task.confirm', { id: task.id, expectedRevision: 2, title: '合并相同流水' });
  assert.equal(task.history.at(-1).title, '账单去重');
  assert.equal(handoff.title, '账单去重');
  assert.equal(task.revision, 3);
  assert.throws(() => authorizeGrant(state, token), /修订/);
});

test('pausing and archiving end work privileges, preserve pending evidence and keep old handoffs closed on restore', () => {
  const { state, act, project, task, activity } = ledger();
  act('task.confirm', { id: task.id, expectedRevision: 1, criteria: ['流水号分别保留'] });
  const old = act('handoff.create', { taskId: task.id });
  const token = act('grant.create', { handoffId: old.id }).token;
  const report = { taskId: task.id, projectId: project.id, handoffId: old.id, revision: 1, inputDigest: old.inputDigest,
    reportId: 'ledger', summary: '合成流水已核对', artifact: { kind: 'git_commit', commit: 'a'.repeat(40) } };
  const delivered = act('delivery.submit', report);
  const candidate = act('candidate.create', { deliveryId: delivered.id });
  act('evidence.add', { candidateId: candidate.id, criterion: '流水号分别保留', result: 'pass', notes: '合成四行' });
  activity(task, 'paused');
  assert.throws(() => authorizeGrant(state, token), /失效/);
  assert.throws(() => act('candidate.decide', { id: candidate.id, decision: 'accept', reason: '已核对', expectedGateDigest: candidate.gate.digest }), /暂停或归档/);
  assert.equal(safeState(state).workflow.projects[0].focusTaskId, null);
  activity(project, 'archived');
  assert.throws(() => activity(task, 'active'), /项目已归档/);
  assert.throws(() => act('task.create', {projectId: project.id, title: '新任务'}), /项目已归档/);
  activity(project, 'active');
  assert.equal(task.activity, 'paused');
  activity(task, 'active');
  assert.throws(() => act('delivery.submit', { ...report, reportId: 'late' }), /交接已经关闭/);
  assert.throws(() => act('grant.create', { handoffId: old.id }), /交接已经关闭/);
  assert.equal(safeState(state).workflow.tasks[0].candidateId, candidate.id);
  act('candidate.decide', { id: candidate.id, decision: 'accept', reason: '保留两笔合成流水', expectedGateDigest: candidate.gate.digest });
  activity(task, 'archived');
  const restored = emptyState();
  restoreBackup(restored, exportBackup(state));
  assert.equal(restored.tasks[0].activity, 'archived');
  assert.equal(restored.tasks[0].status, 'accepted');
  assert.equal(restored.candidates[0].decisions.at(-1).reason, '保留两笔合成流水');
});

test('queued managed work must be cancelled first; a restored task needs a fresh explicit authorization', () => {
  const { state, act, project, task, activity } = ledger();
  act('task.confirm', { id: task.id, expectedRevision: 1, criteria: ['金额可核对'] });
  const start = () => act('codex.start', { taskId: task.id, expectedRevision: 1 }, { codexEnabled: true });
  const prior = start();
  assert.throws(() => activity(project, 'archived'), /先停止/);
  act('codex.cancel', { id: prior.id });
  activity(task, 'paused');
  assert.throws(start, /任务已暂停/);
  activity(task, 'active');
  assert.equal(state.codexRuns.length, 1);
  const current = start();
  assert.notEqual(prior.id, current.id);
  assert.notEqual(prior.handoffId, current.handoffId);
  assert.equal(current.handoffEpoch, task.handoffEpoch);
});
