import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction, authorizeGrant, safeState } from '../src/core.mjs';
import { previewFeatureImport } from '../src/features.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';
import { manualHandoffInstructions } from '../web/src/handoff-view.js';

const owner = { name: 'owner' };
const action = (state, name, input) => applyAction(state, name, input, owner, { codexEnabled: true });

function task(act, project, title, feature, workKind) {
  const item = act('task.create', { projectId: project.id, title, featureId: feature?.id, workKind,
    workScope: '只实现与本任务对应的操作。', criteria: ['合成操作得到预期结果'] });
  return act('task.confirm', { id: item.id, expectedRevision: item.revision });
}

function report(handoff, id = 'batch', commit = 'a'.repeat(40)) {
  const { id: handoffId, taskId, projectId, inputDigest, revision } = handoff;
  return { handoffId, taskId, projectId, inputDigest, revision, reportId: id, summary: '合成结果',
    artifact: { kind: 'git_commit', commit } };
}

function accept(act, item, commit) {
  const handoff = act('handoff.create', { taskId: item.id });
  const { candidateId } = act('delivery.receive', report(handoff, 'accept', commit));
  act('evidence.add', { candidateId, criterion: item.criteria[0], result: 'pass', notes: '合成核对通过' });
  const candidate = act('candidate.verify', { id: candidateId });
  act('candidate.decide', { id: candidateId, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: '合成核对通过' });
  return candidate;
}

test('modular handoffs stay on one leaf across a large project, import, backup and client flows', () => {
  const state = emptyState();
  const act = (name, data) => action(state, name, data);
  const project = act('project.create', { name: '合成大型项目', structureMode: 'modular' });
  const simple = act('project.create', { name: '轻量项目' });
  const foreign = act('feature.create', { projectId: simple.id, name: '别的项目', kind: 'feature' });
  for (let group = 0; group < 8; group++) {
    const key = 'module-' + group;
    const manifest = { schemaVersion: 1, features: [
      { key, name: '模块 ' + group, kind: 'module' },
      ...Array.from({ length: 20 }, (_, index) => ({
        key: key + '-' + index, name: '功能 ' + index, kind: 'feature', parentKey: key,
        code: [{ kind: 'core', path: `src/${key}/feature-${index}.mjs` }],
      })),
    ] };
    const payload = { projectId: project.id, manifest };
    act('feature.import', { ...payload, previewDigest: previewFeatureImport(state, payload).previewDigest });
  }
  const leaves = state.features.filter(item => item.projectId === project.id && item.kind === 'feature');
  assert.equal(leaves.length, 160);
  const tasks = leaves.flatMap((leaf, index) => [task(act, project, '实现 ' + index, leaf), task(act, project, '复验 ' + index, leaf)]);
  const drafts = task(act, project, '整个项目都做完');
  const parent = state.features.find(feature => feature.id === leaves[0].parentId);
  const broad = task(act, project, '整个模块', parent);
  for (const input of [drafts, broad]) {
    assert.throws(() => act('handoff.create', { taskId: input.id }), { publicCode: 'work_boundary_leaf' });
    assert.throws(() => act('codex.start', { taskId: input.id, expectedRevision: input.revision }), { publicCode: 'work_boundary_leaf' });
  }
  assert.throws(() => act('task.setFeature', { id: drafts.id, expectedRevision: drafts.revision, featureId: foreign.id }), { statusCode: 404 });
  const ordinary = task(act, simple, '单项旧任务');
  assert.equal(act('handoff.create', { taskId: ordinary.id }).workBoundary, undefined);

  for (const index of [0, 42, 160, 318]) {
    const item = tasks[index];
    const handoff = act('handoff.create', { taskId: item.id });
    assert.equal(handoff.featureContext.codeRefs.length, 1);
    assert.equal(handoff.workBoundary.featurePath.at(-1), item.featureId);
    assert.equal(handoff.featureContext.codeRefs[0].path, state.codeLinks.find(link => link.featureId === item.featureId).path);
  }
  const target = tasks[1];
  const handoff = act('handoff.create', { taskId: target.id });
  assert.match(manualHandoffInstructions(handoff), /本次修改范围/);
  const grant = act('grant.create', { handoffId: handoff.id });
  assert.equal(authorizeGrant(state, grant.token).handoffId, handoff.id);
  const { candidateId } = act('delivery.receive', report(handoff));
  act('evidence.add', { candidateId, criterion: target.criteria[0], result: 'pass', notes: '旧范围证据' });
  const oldRevision = target.revision;
  act('task.setFeature', { id: target.id, expectedRevision: oldRevision, featureId: leaves[4].id, workScope: '只修复这一项的回执。' });
  assert.equal(target.revision, oldRevision + 1);
  assert.equal(target.currentCandidateId, null);
  assert.throws(() => authorizeGrant(state, grant.token), { statusCode: 409 });
  assert.throws(() => act('delivery.receive', report(handoff, 'late')), { statusCode: 409 });
  assert.throws(() => act('task.setFeature', { id: target.id, expectedRevision: oldRevision, featureId: leaves[7].id }), { statusCode: 409 });
  assert.equal(state.evidence.find(item => item.candidateId === candidateId).notes, '旧范围证据');

  const restored = emptyState();
  restoreBackup(restored, exportBackup(state));
  assert.equal(restored.tasks.length, 323);
  assert.equal(restored.grants.length, 0);
  const newHandoff = action(restored, 'handoff.create', { taskId: target.id });
  assert.deepEqual(newHandoff.featureContext.codeRefs.map(link => link.path), ['src/module-0/feature-4.mjs']);
  assert.notEqual(newHandoff.inputDigest, handoff.inputDigest);
});

test('integration requires two different feature results and rechecks changed boundaries without rewriting owner decisions', () => {
  const state = emptyState();
  const act = (name, input) => action(state, name, input);
  const project = act('project.create', { name: '合成联调', structureMode: 'modular' });
  const feature = (name, kind = 'feature') => act('feature.create', { projectId: project.id, name, kind });
  const firstLeaf = feature('导入');
  const first = task(act, project, '导入课表', firstLeaf);
  const same = task(act, project, '复验导入', firstLeaf);
  const second = task(act, project, '显示变更', feature('变更提示'));
  const joint = task(act, project, '联调导入与变更', feature('改期联调'), 'integration');
  const open = () => act('handoff.create', { taskId: joint.id });
  const plan = (revision, dependencies) => {
    act('project.plan.save', { projectId: project.id, expectedRevision: revision, goal: '合成导入与显示', inScope: '只在合成项目联调', outOfScope: '正式发布',
      milestones: [{ title: '联调', tasks: [{ taskId: first.id }, { taskId: same.id }, { taskId: second.id }, { taskId: joint.id, dependsOn: dependencies }] }] });
    act('project.plan.approve', { projectId: project.id, expectedRevision: revision + 1 });
  };
  assert.throws(open, { publicCode: 'work_boundary_integration' });
  plan(0, [first.id, same.id]);
  assert.throws(open, { publicCode: 'work_boundary_integration' });
  plan(1, [first.id, second.id]);
  assert.throws(open, /先验收/);
  const firstCandidate = accept(act, first, 'a'.repeat(40));
  accept(act, second, 'b'.repeat(40));
  const handoff = open();
  assert.deepEqual(new Set(handoff.workBoundary.dependencies.map(item => item.taskId)), new Set([first.id, second.id]));
  assert.equal(handoff.planningContext.dependencyCommits.length, 2);
  const instructions = manualHandoffInstructions(handoff);
  assert.ok(instructions.includes('导入课表 · ' + first.id + ' · 提交 ' + 'a'.repeat(40)));
  assert.ok(instructions.includes('显示变更 · ' + second.id + ' · 提交 ' + 'b'.repeat(40)));
  const grant = act('grant.create', { handoffId: handoff.id });
  const moveTo = feature('合成模块', 'module');
  act('feature.update', { id: firstLeaf.id, expectedRevision: firstLeaf.revision, parentId: moveTo.id });
  assert.throws(() => authorizeGrant(state, grant.token), /先验收/);
  assert.throws(open, /先验收/);
  assert.equal(firstCandidate.decisions.at(-1).decision, 'accept');
  assert.equal(safeState(state).workflow.tasks.find(item => item.taskId === first.id).boundaryIssue, 'changed');
  assert.equal(safeState(state).workflow.tasks.find(item => item.taskId === joint.id).stage, 'dependency_wait');
});

test('a large integration keeps the original payload limit and requested materials when display names exceed it', () => {
  const state = emptyState();
  const act = (name, payload) => action(state, name, payload);
  const project = act('project.create', { name: '合成项目', structureMode: 'modular' });
  const feature = name => act('feature.create', { projectId: project.id, name, kind: 'feature' });
  const leaves = [feature('通知'), feature('课表')];
  const predecessors = Array.from({ length: 30 }, (_, index) =>
    task(act, project, '前置' + index + '验'.repeat(132), leaves[index % 2]));
  const integration = task(act, project, '合成联调', feature('首页'), 'integration');
  const dependsOn = predecessors.map(entry => entry.id);
  act('project.plan.save', { projectId: project.id, expectedRevision: 0, goal: '核对前置验收', inScope: '合成数据', outOfScope: '发布',
    milestones: [{ title: '联调', tasks: [...dependsOn.map(taskId => ({ taskId })), { taskId: integration.id, dependsOn }] }] });
  act('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
  for (const entry of predecessors) accept(act, entry);
  const selectedMemoryIds = Array.from({ length: 3 }, (_, index) => act('memory.add', {
    projectId: project.id, kind: 'note', title: '测试资料 ' + index, notes: '合'.repeat(4600), source: '合成样本', shareInHandoff: true,
  }).id);
  const handoff = act('handoff.create', { taskId: integration.id, selectedMemoryIds });
  assert.equal(handoff.planningContext.dependencyTitles, undefined);
  assert.equal(handoff.planningContext.dependencyCandidates.length, 30);
  assert.deepEqual(handoff.selectedContext.map(entry => entry.id), selectedMemoryIds);
});

test('old handoffs remain historical after enabling modular mode or splitting a leaf on persisted API', async t => {
  const store = await createStore({ directory: 'memory://' });
  const { app } = createApp({ store, ownerCode: 'synthetic-boundaries', runWorker: false });
  t.after(async () => { await app.close(); await store.close(); });
  const host = '127.0.0.1:4180';
  const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
  const login = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: 'synthetic-boundaries' } });
  headers.cookie = login.headers['set-cookie'].split(';')[0];
  const act = async (name, payload, status = 200) => {
    const response = await app.inject({ method: 'POST', url: '/api/actions/' + name, headers, payload });
    assert.equal(response.statusCode, status, response.body);
    return response.json().result;
  };
  const { projectId, taskId } = await act('onboarding.createProject', { name: '现有项目', goal: '保持历史记录', taskTitle: '更换范围', criterion: '合成核对' });
  const initial = await act('task.confirm', { id: taskId, expectedRevision: 1 });
  const old = await act('handoff.create', { taskId });
  const scoped = handoffId => '/api/agent/projects/' + projectId + '/handoffs/' + handoffId;
  const read = (handoffId, token) => app.inject({ url: scoped(handoffId), headers: { host, authorization: 'Bearer ' + token } });
  const oldGrant = await act('grant.create', { handoffId: old.id });
  await act('project.enableModular', { id: projectId, expectedManagementRevision: 0 });
  assert.equal((await read(old.id, oldGrant.token)).statusCode, 409);
  await act('delivery.receive', report(old), 409);
  const feature = await act('feature.create', { projectId, kind: 'feature', name: '独立操作' });
  const missing = await act('task.setFeature', { id: taskId, featureId: feature.id, workScope: '', expectedRevision: initial.revision });
  await act('handoff.create', { taskId }, 409);
  await act('task.setFeature', { id: taskId, featureId: feature.id, workScope: '只实现独立操作。', expectedRevision: missing.revision });
  const current = await act('handoff.create', { taskId });
  const grant = await act('grant.create', { handoffId: current.id });
  assert.equal((await read(current.id, grant.token)).statusCode, 200);
  const { candidateId } = await act('delivery.receive', report(current));
  await act('evidence.add', { candidateId, criterion: '合成核对', result: 'pass', notes: '原范围已检查' });
  const candidate = await act('candidate.verify', { id: candidateId });
  await act('feature.create', { projectId, kind: 'feature', name: '更细操作', parentId: feature.id });
  assert.equal((await read(current.id, grant.token)).statusCode, 409);
  await act('candidate.decide', { id: candidateId, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: '尝试旧范围' }, 409);
  assert.equal((await store.read()).evidence.some(item => item.candidateId === candidateId), true);
});
