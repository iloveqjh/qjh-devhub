import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction, safeState } from '../src/core.mjs';
import { validatePlanning } from '../src/planning.mjs';
import { emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

function workspace() {
  const state = emptyState();
  const act = (action, input) => applyAction(state, action, input, { name: 'owner' });
  const project = act('project.create', { name: '合成账单', description: '项目描述' });
  const makeTask = (title, projectId = project.id) => {
    const task = act('task.create', { projectId, title, criteria: ['合成检查通过'] });
    return act('task.confirm', { id: task.id, expectedRevision: task.revision });
  };
  const plan = (milestones, expectedRevision = 0, goal = '完成一次本机 CSV 导入') => ({
    projectId: project.id, expectedRevision, goal, inScope: 'CSV 解析和收据验证', outOfScope: '线上发布', milestones,
  });
  const view = () => safeState(state, false).workflow;
  return { state, act, project, makeTask, plan, view };
}

function deliver(act, handoff, commit) {
  const report = act('delivery.submit', {
    schemaVersion: 1, handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId,
    revision: handoff.revision, inputDigest: handoff.inputDigest, reportId: `synthetic-${commit}`, summary: '合成仓库回归完成',
    artifact: { kind: 'git_commit', commit },
  });
  const candidate = act('candidate.create', { deliveryId: report.id });
  act('evidence.add', { candidateId: candidate.id, criterion: handoff.criteria[0], result: 'pass', notes: '本机合成结果' });
  assert.equal(candidate.gate.status, 'ready');
  return candidate;
}

test('confirmed milestone counts choose the first eligible task and pin the dependency artifact in the next handoff', () => {
  const { state, act, project, makeTask, plan, view } = workspace();
  const second = makeTask('检查 CSV 导入回执');
  const first = makeTask('添加合成 CSV 解析');
  const optional = makeTask('微调提示文案');
  const unplanned = makeTask('下版接入其他格式');
  const milestones = [
    { title: '回执验证', outcome: '打开运行收据', tasks: [{ taskId: second.id, dependsOn: [first.id] }] },
    { title: '导入规则', outcome: '读入合成账单', tasks: [{ taskId: first.id }, { taskId: optional.id, required: false }] },
  ];
  const saved = act('project.plan.save', plan(milestones));
  assert.equal(saved.planning.active, null);
  assert.equal(view().projects[0].planning, undefined);
  act('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
  const summary = () => view().projects[0];
  const taskView = (id) => view().tasks.find((task) => task.taskId === id);
  assert.equal(summary().goal, '完成一次本机 CSV 导入');
  assert.equal(summary().focusTaskId, first.id);
  assert.equal(summary().planning.requiredCount, 2);
  assert.equal(summary().planning.acceptedCount, 0);
  assert.deepEqual(summary().planning.unplannedTaskIds, [unplanned.id]);
  assert.equal(taskView(second.id).stage, 'dependency_wait');
  assert.deepEqual(taskView(second.id).unmetDependencyIds, [first.id]);
  assert.throws(() => act('handoff.create', { taskId: second.id }), { statusCode: 409 });

  const firstHandoff = act('handoff.create', { taskId: first.id });
  assert.equal(firstHandoff.planningContext.planRevision, 1);
  assert.equal(firstHandoff.planningContext.milestone.title, '导入规则');
  assert.deepEqual(firstHandoff.planningContext.dependencyCommits, []);
  const firstCommit = 'a'.repeat(40);
  const firstCandidate = deliver(act, firstHandoff, firstCommit);
  assert.equal(summary().planning.acceptedCount, 0);
  act('candidate.decide', { id: firstCandidate.id, decision: 'accept', expectedGateDigest: firstCandidate.gate.digest, reason: '回归通过' });
  assert.equal(summary().planning.acceptedCount, 1);
  assert.equal(summary().focusTaskId, second.id);
  assert.equal(taskView(second.id).stage, 'ready_to_handoff');
  const nextHandoff = act('handoff.create', { taskId: second.id });
  assert.equal(nextHandoff.baselineRef, firstCommit);
  assert.deepEqual(nextHandoff.planningContext.dependencyCommits, [{ taskId: first.id, commit: firstCommit }]);
  assert.equal(nextHandoff.planningContext.goal, summary().goal);
  assert.notEqual(nextHandoff.inputDigest, firstHandoff.inputDigest);

  act('project.plan.save', plan(milestones, 1, '调整下一版目标'));
  assert.equal(summary().goal, '完成一次本机 CSV 导入');
  assert.throws(() => act('project.plan.approve', { projectId: project.id, expectedRevision: 1 }), { statusCode: 409 });
  act('project.plan.approve', { projectId: project.id, expectedRevision: 2 });
  assert.equal(summary().goal, '调整下一版目标');
  assert.equal(project.planning.history[0].revision, 1);
  assert.equal(nextHandoff.planningContext.planRevision, 1);

  const secondCandidate = deliver(act, nextHandoff, 'b'.repeat(40));
  act('task.confirm', { id: first.id, expectedRevision: first.revision });
  assert.equal(taskView(second.id).stage, 'dependency_wait');
  assert.throws(() => act('candidate.decide', {
    id: secondCandidate.id, decision: 'accept', expectedGateDigest: secondCandidate.gate.digest, reason: '上游已失效',
  }), { statusCode: 409 });
  assert.equal(summary().planning.acceptedCount, 0);

  const restored = emptyState();
  restoreBackup(restored, exportBackup(state));
  assert.equal(restored.projects[0].planning.active.revision, 2);
  assert.equal(restored.projects[0].planning.history[0].revision, 1);
  assert.equal(safeState(restored, false).workflow.tasks.find((task) => task.taskId === second.id).stage, 'dependency_wait');

  const renewed = act('handoff.create', { taskId: first.id });
  const renewedCandidate = deliver(act, renewed, 'c'.repeat(40));
  act('candidate.decide', { id: renewedCandidate.id, decision: 'accept', expectedGateDigest: renewedCandidate.gate.digest, reason: '新提交确认' });
  assert.equal(taskView(second.id).stage, 'dependency_changed');
  assert.throws(() => act('candidate.decide', {
    id: secondCandidate.id, decision: 'accept', expectedGateDigest: secondCandidate.gate.digest, reason: '旧基线',
  }), /原交接不一致/);
});

test('plans reject foreign tasks, duplicates, cycles, invalid dependency scope, and stale writes', () => {
  const { state, act, project, makeTask, plan } = workspace();
  const one = makeTask('任务一');
  const two = makeTask('任务二');
  const another = act('project.create', { name: '另一合成项目' });
  const foreign = makeTask('另一个项目的任务', another.id);
  const save = (tasks) => act('project.plan.save', plan([{ title: '合成里程碑', tasks }]));
  assert.throws(() => save([{ taskId: foreign.id }]), { statusCode: 404 });
  assert.throws(() => save([{ taskId: one.id }, { taskId: one.id }]), /只能纳入一个/);
  assert.throws(() => save([{ taskId: one.id, dependsOn: [two.id] }, { taskId: two.id, dependsOn: [one.id] }]), /循环/);
  assert.throws(() => save([{ taskId: one.id, dependsOn: [one.id] }]), /循环/);
  assert.throws(() => save([{ taskId: one.id, dependsOn: [foreign.id] }]), /同一项目计划/);
  assert.throws(() => save([{ taskId: one.id, dependsOn: [two.id] }, { taskId: two.id, required: false }]), /前置任务也应标记为必需/);
  const draft = save([{ taskId: one.id }, { taskId: two.id, dependsOn: [one.id] }]);
  assert.equal(draft.planning.draft.revision, 1);
  assert.throws(() => save([]), { statusCode: 409 });
  act('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
  validatePlanning(state);
  const corrupt = structuredClone(state);
  corrupt.projects[0].planning.active.milestones[0].tasks[0].dependsOn = [two.id];
  assert.throws(() => validatePlanning(corrupt), /循环/);
});

test('the project brief accepts an empty scheduling draft and preserves unplanned legacy tasks', () => {
  const { act, project, makeTask, plan, view } = workspace();
  const existing = makeTask('未放入计划的已有任务');
  const draft = { ...plan([]), inScope: '' };
  act('project.plan.save', draft);
  assert.throws(() => act('project.plan.approve', { projectId: project.id, expectedRevision: 1 }), /本版范围/);
  act('project.plan.save', plan([{ title: '下次安排任务', tasks: [] }], 1));
  act('project.plan.approve', { projectId: project.id, expectedRevision: 2 });
  assert.equal(view().projects[0].planning.requiredCount, 0);
  assert.deepEqual(view().projects[0].planning.unplannedTaskIds, [existing.id]);
  assert.equal(act('handoff.create', { taskId: existing.id }).planningContext, undefined);
});
