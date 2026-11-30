import assert from 'node:assert/strict';
import test from 'node:test';
import { handleDiscovery } from '../src/discovery.mjs';
import { emptyState } from '../src/store.mjs';

function calendarDay(days = 0) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function workspace() {
  const state = emptyState();
  const run = (action, payload) => handleDiscovery(state, action, payload);
  const idea = run('idea.create', { title: 'CSV discovery', notes: 'Private interview record' });
  const plan = {
    cohort: 'People who currently import CSV', eligibility: 'Already performs monthly imports',
    metric: 'An eligible tester completes import', target: 60, minimumSample: 2, budgetMinutes: 45,
    startsOn: calendarDay(), endsOn: calendarDay(3),
  };
  const experimentFields = { hypothesis: 'Clear errors improve imports.', method: 'Record completion', threshold: 'At least 60%', plan };
  return { state, run, idea, plan, experimentFields };
}

test('measurement dates and source types constrain counts, then preserve absent and lost cohorts', () => {
  const { state, run, idea, experimentFields } = workspace();
  assert.throws(() => run('experiment.create', { ideaId: idea.id, ...experimentFields, plan: { ...experimentFields.plan, startsOn: calendarDay(-1) } }), { statusCode: 409 });
  const saved = run('experiment.create', { ideaId: idea.id, ...experimentFields });
  const submit = (data) => run('experiment.observe', { id: saved.id, expectedRevision: 1, decision: 'support', notes: 'Anonymized result', sourceRef: 'Case A', observedOn: calendarDay(), ...data });
  assert.throws(() => submit({ sourceKind: 'observed_action', observedOn: calendarDay(1), sampleKey: 'future', outcome: 'success' }), { statusCode: 400 });
  assert.throws(() => submit({ sourceKind: 'observed_action', observedOn: calendarDay(-1), sampleKey: 'old', outcome: 'success' }), { statusCode: 409 });
  assert.throws(() => submit({ sourceKind: 'ai_hypothesis', sampleKey: 'fake', outcome: 'success' }), { statusCode: 400 });
  submit({ sourceKind: 'ai_hypothesis' });
  assert.equal(saved.result.status, 'unknown');
  submit({ sourceKind: 'observed_action', sampleKey: 'trial-a', outcome: 'absent' });
  assert.deepEqual(saved.result, { status: 'unknown', successes: 0, failures: 0, absent: 1, lost: 0, sampleSize: 1, successRate: null });
  submit({ sourceKind: 'repeat_use', sampleKey: 'Trial-B', outcome: 'success' });
  assert.throws(() => submit({ sourceKind: 'observed_action', sampleKey: 'trial-b', outcome: 'failure' }), { statusCode: 409 });
  submit({ sourceKind: 'observed_action', sampleKey: 'trial-c', outcome: 'lost' });
  assert.equal(saved.result.status, 'not_met');
  assert.equal(saved.result.sampleSize, 3);
  assert.equal(saved.result.successRate, 33.33);
  assert.equal(state.experiments[0].observations.length, 4);
});

test('plan revisions only tally their own observations and retain previous review evidence', () => {
  const { run, idea, plan, experimentFields } = workspace();
  const experiment = run('experiment.create', { ideaId: idea.id, ...experimentFields });
  const planScope = { id: experiment.id, expectedRevision: 1 };
  const measurement = { sampleKey: 'anon-1', outcome: 'failure', sourceKind: 'observed_action', sourceRef: 'Log item 1', observedOn: calendarDay(), decision: 'contradict', notes: 'Could not import.' };
  run('experiment.observe', { ...planScope, ...measurement });
  assert.throws(() => run('experiment.review', { ...planScope, expectedObservationCount: 0, decision: 'hold', reason: 'Waiting for second user' }), { statusCode: 409 });
  run('experiment.review', { ...planScope, expectedObservationCount: 1, decision: 'hold', reason: 'Waiting for second user', nextAction: 'Recruit a second user', revisitOn: calendarDay(2) });
  assert.equal(idea.status, 'paused');
  assert.equal(idea.revisitOn, calendarDay(2));
  run('experiment.revise', { ...planScope, ...experimentFields, plan: { ...plan, target: 50, minimumSample: 1 } });
  assert.throws(() => run('experiment.observe', { ...planScope, ...measurement }), { statusCode: 409 });
  assert.equal(experiment.planHistory[0].result.failures, 1);
  assert.equal(experiment.reviews[0].evidenceIds[0], experiment.observations[0].id);
  assert.equal(experiment.result.status, 'unknown');
  run('experiment.observe', { ...planScope, expectedRevision: 2, ...measurement, outcome: 'success', decision: 'support', notes: 'Imported successfully.' });
  assert.equal(experiment.result.status, 'met');
  assert.equal(experiment.planHistory[0].plan.target, 60);
  assert.equal(experiment.reviews[0].result.successes, 0);
});

test('promotion and trial reviews require project scope and copy only explicit task information', () => {
  const { state, run, idea, plan, experimentFields } = workspace();
  state.projects.push({ id: 'other-project' });
  state.releases.push({ id: 'foreign-release', projectId: 'other-project', status: 'published' });
  assert.throws(() => run('experiment.create', { ideaId: idea.id, ...experimentFields, plan: { ...plan, releaseId: 'foreign-release' } }), { statusCode: 404 });
  run('idea.update', { id: idea.id, expectedRevision: 1, status: 'ready' });
  const promotion = { id: idea.id, expectedRevision: 2, reason: 'Test one use', taskTitle: 'Build local import', mvp: { goal: 'Preview a CSV', scope: 'Offline single file', outOfScope: 'Cloud', budgetMinutes: 60, criteria: ['Preview appears'] } };
  run('idea.promote', promotion);
  run('idea.promote', promotion);
  assert.equal(state.tasks.length, 1);
  assert.deepEqual(state.tasks[0].criteria, ['Preview appears']);
  assert.equal(JSON.stringify(state.tasks[0]).includes('Private interview record'), false);
  state.releases.push({ id: 'own-release', projectId: idea.projectId, outcome: 'published', observedAt: new Date().toISOString() });
  const experiment = run('experiment.create', { ideaId: idea.id, ...experimentFields, plan: { ...plan, releaseId: 'own-release' } });
  const payload = { id: experiment.id, expectedRevision: 1, expectedIdeaRevision: idea.revision, decision: 'pivot', reason: 'Drop report export', nextAction: 'Retest onboarding', taskTitle: 'Simplify the import step' };
  run('experiment.review', payload);
  assert.throws(() => run('experiment.review', payload), { statusCode: 409 });
  assert.equal(state.tasks.length, 2);
  assert.equal(state.tasks[1].discoveryReviewId, experiment.reviews[0].id);
  assert.equal(experiment.plan.releaseId, 'own-release');
});

test('old experiment rows accept legacy entries and can become a measured revision', () => {
  const { state, run, idea, experimentFields } = workspace();
  const old = { id: 'legacy', ideaId: idea.id, hypothesis: 'Old', method: 'Old method', threshold: 'notes', createdAt: new Date().toISOString(), observations: [{ id: 'old-observation', decision: 'contradict', notes: 'Historical evidence' }] };
  state.experiments.push(old);
  run('experiment.observe', { id: old.id, decision: 'inconclusive', notes: 'Still needs more study' });
  run('experiment.revise', { id: old.id, expectedRevision: 1, ...experimentFields });
  assert.equal(old.revision, 2);
  assert.equal(old.observations[0].notes, 'Historical evidence');
  assert.equal(old.planHistory[0].threshold, 'notes');
  assert.equal(old.result.status, 'unknown');
});
