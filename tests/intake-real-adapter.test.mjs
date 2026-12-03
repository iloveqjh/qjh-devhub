import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { createRealIntakeAdapter, resultChecks, reviewerPrompt } from '../src/intake-real-adapter.mjs';
import { loadIntakeRecipe, seedIntakeRecipe } from '../src/intake-recipe.mjs';

const expectedCommand = 'node --test --test-reporter=tap acceptance.test.mjs';
const criteria = ['First generic invariant', 'Second generic invariant'];
const directory = process.cwd();
const output = [
  'TAP version 13', 'ok 1 - First generic invariant', 'not ok 2 - Second generic invariant',
  '  error: wrong result', '1..2', '# tests 2', '# suites 0', '# pass 1',
  '# fail 1', '# cancelled 0', '# skipped 0', '# todo 0',
].join('\n');
const action = { id: 'command-1', command: expectedCommand, cwd: directory, status: 'completed', exitCode: 1, output };

test('independent gate uses only a complete TAP result from the exact command and directory', () => {
  assert.deepEqual(resultChecks(criteria, [action], expectedCommand, directory).checks.map((check) => check.status), ['pass', 'fail']);
  for (const changed of [
    { ...action, command: 'Write-Output "' + expectedCommand + '"' },
    { ...action, output: output.replace('# fail 1', '# fail 0') },
    { ...action, output: output.replace('# skipped 0', '# skipped 1') },
    { ...action, output: output.replace('# todo 0', '') },
    { ...action, exitCode: 0 },
    { ...action, cwd: directory + '-elsewhere' },
  ]) {
    assert.deepEqual(resultChecks(criteria, [changed], expectedCommand, directory).checks.map((check) => check.status), ['not_run', 'not_run']);
  }
  assert.deepEqual(resultChecks(criteria, [action, action], expectedCommand, directory).checks.map((check) => check.status), ['not_run', 'not_run']);
});

test('the reviewer handoff excludes writer instructions and prior failures', () => {
  const prompt = reviewerPrompt({ id: 'dispatch', payload: {
    criteria, candidate: { digest: 'candidate' }, priorFailure: { checks: [{ evidence: 'old failure hint' }] },
  } }, { checkCommand: expectedCommand, initialWriterExercise: 'hidden seeded fault' });
  assert.match(prompt, /candidate/);
  assert.match(prompt, /Second generic invariant/);
  assert.doesNotMatch(prompt, /old failure hint|hidden seeded fault/);
});

async function sampleWorkspaces(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'devhub-real-adapter-test-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    assert.match(basename(root), /^devhub-real-adapter-test-/);
    await rm(root, { recursive: true, force: true });
  });
  const recipe = await loadIntakeRecipe('examples/intake-real-timetable/recipe.json');
  const writer = join(root, 'writer');
  const reviewer = join(root, 'reviewer');
  const artifacts = join(root, 'artifacts');
  const evidence = join(root, 'evidence');
  await Promise.all([seedIntakeRecipe(recipe, writer), seedIntakeRecipe(recipe, reviewer), mkdir(artifacts), mkdir(evidence)]);
  return { recipe, writer, reviewer, artifacts, evidence };
}

const dispatchId = '5294326e-edfd-41b1-98e4-6b4f9f0b5aac';
const turnId = '01a20159-0eea-7bb2-93ee-7193aac21c0d';
const threadId = '01abc159-0eea-7bb2-93ee-7193aac21c0d';
const writerDispatch = { id: dispatchId, role: 'executor', target: threadId, externalRef: turnId,
  status: 'sent', binding: { attemptId: 'attempt-1', revision: 1 } };

test('an ordinary numeric UUID reaches the scoped role transport', async (t) => {
  const project = await sampleWorkspaces(t);
  const adapter = await createRealIntakeAdapter({ ...project,
    transport: {
      send(role, request) {
        assert.equal(role, 'executor');
        assert.equal(request.dispatchId, dispatchId);
        assert(request.instruction.includes(project.recipe.initialWriterExercise));
        return { turnId, done: new Promise(() => {}) };
      },
    },
  });
  const outcome = await adapter.send({ id: dispatchId, role: 'executor', payload: project.recipe }, {});
  assert.deepEqual(outcome, { status: 'sent', externalRef: turnId });
});

test('a restarted host requires the exact finished result and leaves a partial workspace out of review', async (t) => {
  const project = await sampleWorkspaces(t);
  const source = join(project.writer, project.recipe.editableFiles[0]);
  const completeSource = await readFile(source);
  await writeFile(source, 'export function partial() {', 'utf8');
  const completeTurn = { status: 'completed', threadId, turnId, itemId: 'final-response',
    body: { dispatchId, summary: 'Writer finished' }, commands: [], changes: [{ status: 'completed' }] };
  let found;
  const adapter = await createRealIntakeAdapter({ ...project, coldRecovery: true,
    transport: {
      observe: async () => ({ status: 'inProgress', threadId, turnId, source: 'thread/turns/list' }),
      async lookup(role, query) {
        assert.equal(role, 'executor');
        assert.equal(query.dispatchId, dispatchId);
        assert.equal(query.turnId, turnId);
        return found;
      },
    },
  });

  for (found of [
    null,
    { ...completeTurn, status: 'interrupted' },
    { ...completeTurn, status: 'failed' },
    { ...completeTurn, turnId: threadId },
    { ...completeTurn, itemId: null },
    { ...completeTurn, body: { ...completeTurn.body, dispatchId: threadId } },
    { ...completeTurn, commands: [{ status: 'inProgress' }] },
    { ...completeTurn, changes: [] },
  ]) {
    assert.deepEqual(await adapter.lookup(writerDispatch, {}), { status: 'unknown', externalRef: turnId });
    assert.deepEqual(await readdir(project.artifacts), []);
    assert.deepEqual(await readdir(project.evidence), []);
  }

  found = completeTurn;
  await writeFile(source, Buffer.concat([completeSource, Buffer.from('\n// completed synthetic change\n')]));
  const recovered = await adapter.lookup(writerDispatch, {});
  assert.equal(recovered.status, 'sent');
  assert.equal(recovered.receipt.id, turnId);
  assert.deepEqual(recovered.receipt.binding, writerDispatch.binding);
  assert.equal(recovered.receipt.result.exited, true);
  assert.equal((await readdir(project.artifacts)).length, 1);
  assert.equal((await readdir(project.evidence)).length, 1);
});

test('a final Codex reply without an actual change pauses before creating a candidate', async (t) => {
  const project = await sampleWorkspaces(t);
  const adapter = await createRealIntakeAdapter({ ...project, transport: {
    async lookup() {
      return { status: 'completed', threadId, turnId, itemId: 'final-response',
        body: { dispatchId, summary: 'Reply without editing' }, commands: [{ status: 'completed' }], changes: [] };
    },
  } });
  const outcome = await adapter.lookup(writerDispatch, {});
  assert.equal(outcome.receipt.result.exited, true);
  assert.equal(outcome.receipt.result.scopeOk, false);
  assert.match(outcome.receipt.result.artifactError, /没有代码改动/);
  assert.deepEqual(await readdir(project.artifacts), []);
  assert.equal((await readdir(project.evidence)).length, 1);
});

test('a surviving host can still attest a live writer on the original turn', async (t) => {
  const project = await sampleWorkspaces(t);
  const adapter = await createRealIntakeAdapter({ ...project,
    transport: {
      observe: async () => ({ status: 'inProgress', threadId, turnId, source: 'turn/start' }),
      lookup: async () => assert.fail('The same-host live observation already established the original turn.'),
    },
  });
  assert.deepEqual(await adapter.lookup(writerDispatch, {}), { status: 'sent', externalRef: turnId, activity: 'active' });
});

test('a recovered interrupted acknowledgement identifies the original turn without creating a candidate', async (t) => {
  const project = await sampleWorkspaces(t);
  const adapter = await createRealIntakeAdapter({ ...project, coldRecovery: true,
    transport: {
      lookup(role, query) {
        assert.equal(role, 'executor');
        assert.equal(query.dispatchId, dispatchId);
        assert.equal(query.turnId, undefined);
        return { status: 'interrupted', threadId, turnId };
      },
    },
  });
  assert.deepEqual(await adapter.lookup({ ...writerDispatch, externalRef: undefined }, {}), { status: 'unknown', externalRef: turnId });
  assert.deepEqual(await readdir(project.artifacts), []);
  assert.deepEqual(await readdir(project.evidence), []);
});
