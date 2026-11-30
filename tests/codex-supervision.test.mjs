import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CodexRunError, launchManagedCodex, readManagedCli } from '../src/codex-runner.mjs';
import { createCodexWorker, currentManagedReceipt } from '../src/codex-worker.mjs';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

// A local fixture process performs actual authenticated HTTP calls. Its JSONL
// command events stand in for Codex; fixed commit/test verification is covered
// separately by the executor tests and the synthetic real-provider release run.
async function syntheticCli() {
  const { url, token, body, hang } = JSON.parse(process.env.DEVHUB_SYNTHETIC);
  const emit = event => console.log(JSON.stringify(event));
  const item = value => emit({ type: 'item.completed', item: value });
  const call = async (tool, suffix, report) => {
    const response = await fetch(url + suffix, { method: report ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, ...(report && { 'content-type': 'application/json' }) },
      ...(report && { body: JSON.stringify(report) }) });
    if (!response.ok) throw new Error('fixture HTTP ' + response.status);
    const result = await response.json();
    item({ type: 'mcp_tool_call', server: 'devhub', tool, status: 'completed', result });
    return result;
  };
  await call('get_handoff', '');
  await call('report_direction', '/direction', { ...body, reportId: body.reportId + '-direction-1',
    approach: '核对合成账单', reason: '验证边界', nextAction: '回传示例' });
  for (const command of ['node --test test.test.mjs', 'git commit']) item({ type: 'command_execution', command, exit_code: 0 });
  const result = await call('submit_delivery', '/deliveries', { ...body, summary: '合成进程管理测试',
    artifact: { kind: 'git_commit', commit: 'b'.repeat(40) } });
  if (hang) setInterval(() => {}, 60_000);
  else {
    item({ type: 'agent_message', text: JSON.stringify({ deliveryId: result.deliveryId }) });
    emit({ type: 'turn.completed' });
    process.stdout.write('', () => process.exit(0));
  }
}

test('a persisted local HTTP delivery is returned once on natural exit or supervised stop', { skip: process.platform !== 'win32' }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'devhub-codex-stop-'));
  const store = await createStore({ directory: join(temp, 'data') });
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const { app } = createApp({ port, store, runWorker: false, ownerCode: 'synthetic' });
  await app.listen({ port, host: '127.0.0.1' });
  t.after(async () => { await app.close(); await store.close(); await rm(temp, { recursive: true, force: true }); });
  for (const hang of [true, false]) {
    const { result: { run, grant, handoff } } = await store.mutate(state => {
      const act = (action, data, name = 'owner') => applyAction(state, action, data, { name }, { codexEnabled: true });
      const project = act('project.create', { name: '合成账单' });
      const task = act('task.create', { projectId: project.id, title: '测试本机收尾', criteria: ['人工核对'] });
      act('task.confirm', { id: task.id, expectedRevision: 1 });
      const queued = act('codex.start', { taskId: task.id, expectedRevision: 1 });
      return act('codex.claim', { id: queued.id }, 'codex_worker');
    });
    const findReceipt = async () => currentManagedReceipt(await store.read(), run, grant.id, true);
    const body = { taskId: run.taskId, projectId: run.projectId, handoffId: handoff.id, inputDigest: handoff.inputDigest,
      revision: run.revision, reportId: run.reportId };
    const fixture = { url: `http://127.0.0.1:${port}/api/agent/projects/${run.projectId}/handoffs/${handoff.id}`, body, token: grant.token, hang };
    const result = await launchManagedCodex({ executable: process.execPath, args: ['-e', `(${syntheticCli.toString()})().catch(() => { process.exitCode = 1; })`],
      cwd: temp, env: { ...process.env, DEVHUB_SYNTHETIC: JSON.stringify(fixture) }, jobName: 'DevHub.Codex.' + randomUUID(),
      timeoutMs: 15_000, deliveryGraceMs: hang ? 80 : 6000, receiptPollMs: 40, findPersistedReceipt: findReceipt });
    const saved = await findReceipt();
    assert.ok(saved);
    assert.equal(result.processGroupStopped, true);
    const { deliveryId, ...exit } = readManagedCli(result, true, saved);
    assert.equal(deliveryId, saved.id);
    assert.equal(exit.method, hang ? 'supervisor_stop' : 'natural');
    assert.equal(exit.naturalExit, !hang);
    assert.equal(exit.turnCompleted, !hang);
    assert.equal(exit.code, hang ? null : 0);
    const state = await store.read();
    assert.equal(state.deliveries.filter(item => item.reportId === run.reportId).length, 1);
    assert.equal(state.candidates.length, hang ? 0 : 1);
    for (const invalidate of [
      s => { s.codexRuns.at(-1).attempt++; }, s => { s.codexRuns.at(-1).status = 'stale'; },
      s => { s.grants.at(-1).revokedAt = new Date().toISOString(); }, s => { s.tasks.at(-1).revision++; },
      s => { s.deliveries.at(-1).sourceIdentity = 'wrong'; }, s => { s.deliveries.at(-1).reportId = 'wrong'; },
      s => { s.deliveries.push({ ...s.deliveries.at(-1), id: 'duplicate' }); }, s => { s.directionReports = []; },
      s => { s.audit = s.audit.filter(entry => entry.action !== 'handoff.read'); },
    ]) {
      const bad = structuredClone(state);
      invalidate(bad);
      assert.equal(currentManagedReceipt(bad, run, grant.id, true), null);
    }
    assert.throws(() => readManagedCli({ ...result, stdout: result.stdout.replaceAll('report_direction', 'other') }, true, saved), /方向/);
    assert.throws(() => readManagedCli(result, true, { id: 'different' }), /匹配|正常结束|不一致/);
    await store.mutate(s => applyAction(s, 'codex.finish', { id: run.id, attempt: run.attempt, verification: { exit,
      deliveryId, commit: saved.artifact.commit, changedFiles: ['fixture.mjs'], tests: { passed: 1, total: 1, exitCode: 0 } } }, { name: 'codex_worker' }));
    const completed = await store.read();
    const restored = emptyState();
    restoreBackup(restored, exportBackup(completed));
    assert.deepEqual(restored.codexRuns.at(-1).verification.exit, exit);
    if (!hang) {
      const historical = structuredClone(completed);
      delete historical.codexRuns.at(-1).verification.exit.method;
      const legacy = emptyState();
      restoreBackup(legacy, exportBackup(historical));
      assert.equal(legacy.codexRuns.at(-1).verification.exit.naturalExit, true);
    }
    completed.codexRuns.at(-1).verification.exit = { ...exit, code: 42 };
    assert.throws(() => restoreBackup(emptyState(), exportBackup(completed)), /结束回执/);
  }
});

function fixtureProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.startCodex = () => {};
  child.unref = () => {};
  child.kill = () => { setImmediate(() => { child.emit('exit', null); child.emit('close', null); }); return true; };
  setImmediate(() => child.emit('spawn'));
  return child;
}

test('missing persisted receipts retain the full deadline and an unconfirmed process group is quarantined', async () => {
  const defaults = { timeoutMs: 45, receiptPollMs: 2, deliveryGraceMs: 3 };
  let polls = 0;
  await assert.rejects(launchManagedCodex({ ...defaults, findPersistedReceipt: async () => { polls++; return null; } },
    { spawnGroup: fixtureProcess, groupStopped: async () => true }), /限定时间/);
  assert.ok(polls > 1);
  await assert.rejects(launchManagedCodex({ ...defaults, findPersistedReceipt: async () => ({ id: 'saved' }) },
    { spawnGroup: fixtureProcess, groupStopped: async () => false }), error => error.uncertain === true && /均已停止/.test(error.message));
});

test('a process-group verification failure holds subsequent claims until confirmed recovery', async t => {
  const store = await createStore({ directory: 'memory://' });
  t.after(() => store.close());
  let executions = 0;
  const worker = createCodexWorker({ store, executor: { available: true, inspect: async () => ({}),
    async execute() { executions++; throw new CodexRunError('未确认进程组停止', true); },
    async verifyStopped() { return true; } } });
  await store.mutate(state => {
    const action = (name, data) => applyAction(state, name, data, { name: 'owner' }, { codexEnabled: true });
    const project = action('project.create', { name: '合成隔离' });
    for (const title of ['第一项', '第二项']) {
      const task = action('task.create', { projectId: project.id, title, criteria: ['人工复查'] });
      action('task.confirm', { id: task.id, expectedRevision: 1 });
      action('codex.start', { taskId: task.id, expectedRevision: 1 });
    }
  });
  await worker.tick();
  await worker.tick();
  const state = await store.read();
  assert.equal(executions, 1);
  assert.deepEqual(state.codexRuns.map(run => run.status), ['interrupted', 'queued']);
  assert.equal(state.codexRuns[0].uncertain, true);
  assert.ok(state.grants[0].revokedAt);
  assert.equal(state.candidates.length, 0);
});
