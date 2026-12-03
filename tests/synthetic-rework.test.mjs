import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { applyAction } from '../src/core.mjs';
import { seedDemo } from '../src/demo.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, emptyState } from '../src/store.mjs';
import { buildReworkFixture, recoverRunsOnStart, reworkMode, reviewReworkFixture } from '../src/synthetic-rework.mjs';

const owner = { name: 'owner' };
const worker = { name: 'worker' };
const options = { syntheticRework: true };
const badOutput = buildReworkFixture(false);

test('opt-in synthetic rework resumes one persisted attempt and stops at owner acceptance', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'devhub-synthetic-rework-'));
  let store = await createStore({ directory });
  t.after(() => store.close());
  const { state: seeded } = await store.mutate(seedDemo);
  const fixture = seeded.tasks.find(task => task.fixture);

  await assert.rejects(store.mutate(state => applyAction(state, 'run.create', { taskId: fixture.id, mode: reworkMode }, owner)),
    { statusCode: 409 });
  const regular = seeded.tasks.find(task => !task.fixture);
  await assert.rejects(store.mutate(state => applyAction(state, 'run.create', { taskId: regular.id, mode: reworkMode }, owner, options)),
    { statusCode: 409 });

  const update = (action, data, actor) => store.mutate(state => applyAction(state, action, data, actor, options));
  const { result: first } = await update('run.create', { taskId: fixture.id, mode: reworkMode }, owner);
  assert.equal(first.status, 'awaiting_approval');
  await assert.rejects(update('run.claim', { id: first.id }, worker), { statusCode: 409 });
  await update('run.approve', { id: first.id }, owner);
  const { result: claimed } = await update('run.claim', { id: first.id }, worker);
  await update('run.step', { id: first.id, attemptToken: claimed.attemptToken, role: 'builder', output: badOutput }, worker);
  await store.close();

  store = await createStore({ directory });
  const { state: resumed } = await store.mutate(state => recoverRunsOnStart(state, true));
  assert.equal(resumed.runs[0].status, 'queued');
  assert.equal(resumed.runs[0].id, first.id);
  assert.equal(resumed.runs[0].steps.length, 1);
  assert.ok(resumed.runs[0].recoveredAt);
  assert.equal(resumed.runs[0].attemptToken, undefined);

  const { app, runner } = createApp({ store, ownerCode: 'synthetic', demoMode: true,
    runnerSettings: { syntheticRework: true }, runWorker: false });
  t.after(() => app.close());
  await runner.tick();
  const failed = await store.read();
  const rework = failed.runs.find(run => run.retryOf === first.id);
  assert.ok(rework);
  assert.equal(rework.status, 'queued');
  assert.equal(rework.requirementRevision, first.revision);
  assert.equal(rework.revision, first.revision + 1);
  assert.notEqual(rework.handoffId, first.handoffId);
  assert.equal(rework.priorFailure.checks[0].criterion, '保留原有浅色主题');
  assert.equal(failed.runs[0].steps.length, 2);
  assert.equal(failed.runs[0].status, 'reworked');
  await assert.rejects(update('run.finish', { id: first.id, attemptToken: claimed.attemptToken }, worker), { statusCode: 409 });

  await runner.tick();
  await runner.tick();
  const final = await store.read();
  assert.equal(final.runs.length, 2);
  assert.equal(final.deliveries.length, 2);
  assert.equal(final.releases.length, 0);
  const [oldCandidate, newCandidate] = final.candidates;
  assert.equal(oldCandidate.status, 'returned');
  assert.equal(oldCandidate.gate.status, 'blocked');
  assert.equal(newCandidate.status, 'pending');
  assert.equal(newCandidate.gate.status, 'ready');
  assert.notEqual(newCandidate.digest, oldCandidate.digest);
  assert.ok(final.candidates.every(candidate => candidate.decisions.length === 0));
  assert.deepEqual(final.tasks.find(task => task.id === fixture.id).criteria, fixture.criteria);
  assert.deepEqual(final.evidence.map(item => item.result), ['pass', 'fail', 'pass', 'pass']);
  assert.ok(final.evidence.every(item => item.environment === 'local-fixture'));
  assert.equal(final.audit.filter(entry => entry.action === 'run.rework').length, 1);
});

test('mismatched review receipts cannot advance, and second failure cannot schedule another rework', () => {
  const state = emptyState();
  seedDemo(state);
  const taskId = state.tasks.find(task => task.fixture).id;
  const update = (action, data, actor = worker) => applyAction(state, action, data, actor, options);
  const run = update('run.create', { taskId, mode: reworkMode }, owner);
  update('run.approve', { id: run.id }, owner);
  function completeAttempt(id, invalidReview = false) {
    const { attemptToken } = update('run.claim', { id });
    const identity = { id, attemptToken };
    update('run.step', { ...identity, role: 'builder', output: badOutput });
    const reviewer = reviewReworkFixture(badOutput.artifact);
    if (invalidReview) reviewer.candidateDigest = '0'.repeat(64);
    update('run.step', { ...identity, role: 'reviewer', output: reviewer });
    return update('run.finish', identity);
  }
  assert.throws(() => completeAttempt(run.id, true), { statusCode: 409 });
  assert.equal(state.candidates.length, 0);
  assert.equal(state.deliveries.length, 0);
  // A persisted corrupted receipt fails closed. Replace it only in this test fixture.
  run.steps[1].output = reviewReworkFixture(badOutput.artifact);
  update('run.finish', { id: run.id, attemptToken: run.attemptToken });
  const retry = state.runs.find(row => row.retryOf === run.id);
  completeAttempt(retry.id);
  assert.equal(retry.status, 'failed');
  assert.equal(state.runs.length, 2);
  assert.equal(state.candidates[1].gate.status, 'blocked');
  assert.equal(state.candidates[1].decisions.length, 0);
});
