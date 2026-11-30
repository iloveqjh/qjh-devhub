import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunner } from '../src/agents.mjs';

function fixtureLedger({ mode = 'fixture', afterStep } = {}) {
  const run = {
    id: 'run-one', projectId: 'sample-project', taskId: 'sample-task',
    revision: 1, status: 'queued', mode, handoffId: 'handoff-one',
    handoffDigest: 'a'.repeat(64), steps: [],
    input: {
      id: 'handoff-one', projectId: 'sample-project', taskId: 'sample-task',
      revision: 1, inputDigest: 'a'.repeat(64), title: 'Show hints',
      description: 'Show hints without changing the theme.',
      criteria: ['Hints visible', 'Light theme preserved'],
      allowedPaths: ['settings.json'], baseline: { showHints: false, theme: 'light' },
    },
  };
  const state = { runs: [run] };
  const actions = [];
  return {
    run, actions,
    read: () => structuredClone(state),
    async apply(action, payload, context) {
      assert.equal(context.actor, 'worker');
      assert.equal(payload.id, run.id);
      actions.push(action);
      if (action === 'run.claim') {
        assert.equal(run.status, 'queued');
        run.status = 'running';
        run.attemptToken = 'one-attempt';
      } else {
        assert.equal(payload.attemptToken, run.attemptToken);
        if (action === 'run.step') {
          run.steps.push({ role: payload.role, output: payload.output });
          afterStep?.(run);
        } else if (action === 'run.finish') {
          run.status = 'succeeded';
        } else if (action === 'run.fail') {
          run.status = 'failed';
          run.reason = payload.reason;
          run.uncertain = payload.uncertain;
        }
      }
      return { result: structuredClone(run), state: structuredClone(state) };
    },
  };
}

test('explicit tick serializes competing calls and persists two simulated roles', async () => {
  const ledger = fixtureLedger();
  const runner = createRunner(ledger);
  assert.deepEqual(ledger.actions, []);

  const inFlight = runner.tick();
  assert.equal(runner.tick(), inFlight);
  const result = await inFlight;

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(ledger.actions, ['run.claim', 'run.step', 'run.step', 'run.finish']);
  assert.deepEqual(result.steps.map(step => step.role), ['builder', 'reviewer']);
  assert.deepEqual(result.steps[0].output.artifact, {
    path: 'settings.json', content: { showHints: true, theme: 'light' },
  });
  assert.match(result.steps[0].output.summary, /模拟/);
  assert.equal(result.steps[1].output.criteria.length, 2);
});

test('cancellation after the first step suppresses the second step and delivery', async () => {
  const ledger = fixtureLedger({ afterStep: run => { run.status = 'cancelled'; } });
  const runner = createRunner(ledger);
  assert.equal(await runner.tick(), null);
  assert.equal(ledger.run.status, 'cancelled');
  assert.deepEqual(ledger.actions, ['run.claim', 'run.step']);
});

test('real model calls require an explicit local configuration and reject cloud tags', async () => {
  const ledger = fixtureLedger({ mode: 'ollama' });
  const runner = createRunner({
    ...ledger, modelName: 'model-1:cloud', modelDigest: 'b'.repeat(64), localOnly: true,
  });
  const result = await runner.tick();
  assert.equal(result.status, 'failed');
  assert.equal(result.uncertain, false);
  assert.match(result.reason, /完整标签与摘要/);
  assert.deepEqual(ledger.actions, ['run.claim', 'run.fail']);
});

test('changing the configured model invalidates an already approved real run', async () => {
  const ledger = fixtureLedger({ mode: 'ollama' });
  ledger.run.model = { name: 'model-1:local', digest: 'a'.repeat(64) };
  const runner = createRunner({
    ...ledger, modelName: 'model-1:local', modelDigest: 'b'.repeat(64), localOnly: true,
  });
  const result = await runner.tick();
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /审批所绑定的模型已变化/);
  assert.deepEqual(ledger.actions, ['run.claim', 'run.fail']);
});

test('changed snapshot or different path is stopped before either role', async () => {
  const ledger = fixtureLedger();
  ledger.run.input.allowedPaths = ['../../settings.json'];
  const runner = createRunner(ledger);
  assert.equal((await runner.tick()).status, 'failed');
  assert.deepEqual(ledger.actions, ['run.claim', 'run.fail']);
});
