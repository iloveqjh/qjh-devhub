import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAction } from '../src/core.mjs';
import { previewFeatureImport } from '../src/features.mjs';
import { emptyState } from '../src/store.mjs';

const oldRef = 'a'.repeat(40);
const newRef = 'b'.repeat(40);
const linksAt = ref => Array.from({ length: 25 }, (_, i) => ({
  kind: 'core', repository: 'app', path: 'src/part-' + i + '.js', gitRef: ref, lineStart: 1,
}));

function fixture() {
  const state = emptyState();
  const act = (action, input) => applyAction(state, action, input, { name: 'owner' });
  const project = act('project.create', { name: '合成的跨版本功能地图' });
  const importCode = code => {
    const manifest = { schemaVersion: 1, features: [{ key: 'billing', kind: 'feature', name: '账单', code }] };
    const payload = { projectId: project.id, manifest };
    const { previewDigest } = previewFeatureImport(state, payload);
    return act('feature.import', { ...payload, previewDigest });
  };
  const task = (title, baselineRef) => {
    const item = act('task.create', { title, baselineRef, projectId: project.id, featureId: state.features[0].id, criteria: ['合成验证通过'] });
    return act('task.confirm', { id: item.id, expectedRevision: item.revision });
  };
  const handoff = item => act('handoff.create', { taskId: item.id });
  return { state, project, act, importCode, task, handoff };
}

test('25 locations re-imported at a different commit hand off the requested or latest revision before truncation', () => {
  const { state, importCode, task, handoff } = fixture();
  importCode(linksAt(oldRef));
  const work = task('按地图核验');
  const initial = handoff(work);
  const frozen = structuredClone(initial);
  assert.equal(importCode(linksAt(newRef)).addedCodeLinks, 25);
  assert.equal(state.codeLinks.length, 50);
  assert.equal(importCode(linksAt(oldRef)).addedCodeLinks, 0);
  for (const [item, expected] of [[work, newRef], [task('复核旧版本', oldRef), oldRef]]) {
    const { codeRefs, totalCodeRefs } = handoff(item).featureContext;
    assert.equal(totalCodeRefs, 50);
    assert.equal(codeRefs.length, 24);
    assert.equal(new Set(codeRefs.map(link => link.path)).size, 24);
    assert.ok(codeRefs.every(link => link.gitRef === expected));
  }
  importCode([{ ...linksAt(oldRef)[0], repository: 'services' }]);
  const refs = handoff(work).featureContext.codeRefs;
  assert.equal(refs.filter(link => link.repository === 'app' && link.gitRef === newRef).length, 23);
  assert.equal(refs.filter(link => link.repository === 'services' && link.gitRef === oldRef).length, 1);
  assert.deepEqual(initial, frozen);
});

test('a partial batch retains untouched locations, including independent ranges in the same file', () => {
  const { importCode, task, handoff } = fixture();
  const source = { kind: 'core', repository: 'app', path: 'src/service.ts', gitRef: oldRef };
  const range = (symbol, lineStart) => ({ ...source, symbol, lineStart });
  importCode([range('load', 5), range('run', 20), range('run', 100), range('', 60), range('', 80)]);
  importCode([{ ...range('load', 8), gitRef: newRef }, { ...range('run', 20), gitRef: newRef }]);
  const { codeRefs } = handoff(task('复核部分更新')).featureContext;
  assert.deepEqual(codeRefs.map(row => [row.symbol, row.lineStart, row.gitRef]), [
    ['load', 8, newRef], ['run', 20, newRef], ['run', 100, oldRef], ['', 60, oldRef], ['', 80, oldRef],
  ]);
});

test('a successful dependency supplies the feature baseline when the next task has no explicit commit', () => {
  const { project, act, importCode, task, handoff } = fixture();
  importCode(linksAt(oldRef));
  importCode(linksAt(newRef));
  const first = task('生成合成交付');
  const next = task('核对交付');
  act('project.plan.save', { projectId: project.id, expectedRevision: 0, goal: '验收合成账单', inScope: '本机测试', outOfScope: '发布',
    milestones: [{ title: '检查', outcome: '验证通过', tasks: [{ taskId: first.id }, { taskId: next.id, dependsOn: [first.id] }] }] });
  act('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
  const step = handoff(first);
  const delivery = act('delivery.submit', { schemaVersion: 1, handoffId: step.id, projectId: project.id, taskId: first.id,
    revision: step.revision, inputDigest: step.inputDigest, reportId: 'old-commit', summary: '合成测试成功', artifact: { kind: 'git_commit', commit: oldRef } });
  const candidate = act('candidate.create', { deliveryId: delivery.id });
  act('evidence.add', { candidateId: candidate.id, criterion: step.criteria[0], result: 'pass', notes: '已在合成账本运行' });
  act('candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: candidate.gate.digest, reason: '检查通过' });
  const derived = handoff(next);
  assert.equal(derived.baselineRef, oldRef);
  assert.equal(derived.featureContext.codeRefs.length, 24);
  assert.ok(derived.featureContext.codeRefs.every(link => link.gitRef === oldRef));
});
