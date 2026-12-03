import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startIntakePilot } from './helpers/intake-app.mjs';
import { authorizeIntakeDispatch, claimIntakeDispatch, saveIntakeReceipt } from '../src/intake.mjs';
import { emptyState, restoreBackup } from '../src/store.mjs';

const requestText = '调课后旧课还在';

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function setup(t, wrapAdapter, intakeRecovery) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'devhub-intake-test-'));
  let pilot;
  t.after(async () => {
    await pilot?.close();
    const target = await realpath(directory);
    assert.equal(dirname(target), temp);
    assert.match(basename(target), /^devhub-intake-test-/);
    await rm(target, { recursive: true, force: true });
  });
  async function open(wrap, intakeReadOnly = false) {
    const port = await freePort();
    const own = randomBytes(16).toString('hex');
    pilot = await startIntakePilot({ directory, port, ownerCode: own, wrapAdapter: wrap,
      intakeRecovery, intakeReadOnly, runIntakeWorker: false });
    const host = '127.0.0.1:' + port;
    const headers = { host, origin: 'http://' + host, 'x-devhub-request': '1' };
    const session = await pilot.app.inject({ method: 'POST', url: '/api/session', headers, payload: { code: own } });
    assert.equal(session.statusCode, 200);
    const cookie = session.headers['set-cookie'].split(';')[0];
    return {
      ...pilot,
      api: (url, payload, authed = true) => pilot.app.inject({
        url, method: payload === undefined ? 'GET' : 'POST', payload,
        headers: authed ? { ...headers, cookie } : headers,
      }),
    };
  }
  return {
    instance: await open(wrapAdapter),
    async restart(wrap, intakeReadOnly) {
      await pilot.close();
      pilot = undefined;
      return open(wrap, intakeReadOnly);
    },
  };
}

async function post(hub, action, payload, expected = 200) {
  const response = await hub.api('/api/actions/' + action, payload);
  assert.equal(response.statusCode, expected, response.body);
  return response.json().result;
}

function submit(hub, raw = requestText) {
  return post(hub, 'intake.submit', { raw, projectId: hub.config.projectId });
}

async function until(hub, condition, steps = 35) {
  for (let iteration = 0; iteration < steps; iteration++) {
    const state = await hub.store.read();
    if (condition(state)) return state;
    await hub.intake.tick();
  }
  assert.fail('状态未到预期 ' + JSON.stringify(await view(hub)));
}

async function view(hub) {
  const response = await hub.api('/api/intake');
  assert.equal(response.statusCode, 200);
  return response.json();
}

function receiptValue(row, result = row.result, id = row.externalId) {
  return { id, binding: row.binding, result };
}

test('one typed request completes one fail/retry/pass loop, with native evidence and human acceptance', async (t) => {
  const h = await setup(t);
  const hub = h.instance;
  const { projectId } = hub.config;
  assert.equal((await hub.api('/api/intake', undefined, false)).statusCode, 401);
  const vague = await post(hub, 'intake.submit', { raw: '先讨论一下课表' });
  assert.equal(vague.state, 'draft');
  const ownerDraft = await submit(hub, '先看看有哪些风险');
  assert.equal(ownerDraft.state, 'draft');
  assert.equal((await hub.store.read()).intakeDispatches.length, 0);
  await post(hub, 'intake.submit', { raw: requestText, projectId: 'foreign' }, 404);
  const req = await submit(hub);
  assert.equal(req.raw, requestText);
  const early = await until(hub, (state) => state.candidates.length === 1);
  await post(hub, 'candidate.decide', { id: early.candidates[0].id, decision: 'accept',
    expectedGateDigest: early.candidates[0].gate?.digest, reason: '证据未齐的越门测试' }, 409);
  const good = await until(hub, (state) => state.intakeRequests.find((row) => row.id === req.id).state === 'awaiting_acceptance');
  const row = good.intakeRequests.find((item) => item.id === req.id);
  assert.equal(row.retryCount, 1);
  assert.equal(row.requirementVersion, 1);
  const [first, corrected] = row.attempts;
  const visibleAttempts = (await view(hub)).items.find((item) => item.id === req.id).attempts;
  assert.deepEqual(visibleAttempts.map((attempt) => attempt.dispatches.map((dispatch) => dispatch.role)),
    [['controller', 'executor', 'reviewer', 'controller'], ['controller', 'executor', 'reviewer', 'controller']]);
  assert.ok(visibleAttempts.every((attempt) => attempt.requirementVersion === 1 &&
    attempt.dispatches.every((dispatch) => !Object.hasOwn(dispatch, 'target') && !Object.hasOwn(dispatch, 'payload'))));
  assert.equal(first.review, 'fail');
  assert.equal(corrected.review, 'pass');
  assert.notEqual(first.id, corrected.id);
  assert.notEqual(first.candidate.id, corrected.candidate.id);
  assert.notEqual(first.binding.handoffId, corrected.binding.handoffId);
  assert.notEqual(first.binding.inputDigest, corrected.binding.inputDigest);
  assert.equal(corrected.binding.revision, first.binding.revision + 1);
  assert.deepEqual(first.payload.criteria, corrected.payload.criteria);
  const failure = good.evidence.find((evidence) => evidence.candidateId === first.candidate.id && evidence.result === 'fail');
  assert.match(failure.criterion, /B 班/);
  const failFile = good.attachments.find((file) => file.evidenceId === failure.id);
  const data = await hub.api('/api/attachments/' + failFile.id);
  assert.equal(data.statusCode, 200);
  assert.match(data.body, /预期：.*"B"/);
  assert.match(data.body, /实际：/);
  assert.equal(good.evidence.filter((entry) => entry.candidateId === corrected.candidate.id && entry.result === 'pass').length, 5);
  assert.equal(good.tasks.find((task) => task.id === req.taskId).status, 'delivered');
  assert.deepEqual(good.releases, []);
  const firstReviewDispatch = good.intakeDispatches.find((d) => d.role === 'reviewer' && d.binding.attemptId === first.id);
  const oldReview = good.intakeReceipts.find((receipt) => receipt.dispatchId === firstReviewDispatch.id);
  await hub.store.mutate((state) => {
    assert.equal(saveIntakeReceipt(state, hub.config, firstReviewDispatch.id, receiptValue(oldReview)).duplicate, true);
    const oldPositive = { ...oldReview.result, checks: oldReview.result.checks.map((item) => ({ ...item, status: 'pass' })) };
    assert.equal(saveIntakeReceipt(state, hub.config, firstReviewDispatch.id,
      receiptValue(oldReview, oldPositive, 'late-previous-candidate')).status, 'ignored');
  });
  await hub.intake.tick();
  const afterReplay = await hub.store.read();
  assert.equal(afterReplay.intakeDispatches.length, good.intakeDispatches.length);
  assert.equal(afterReplay.evidence.length, good.evidence.length);
  assert.equal(afterReplay.tasks.find((item) => item.id === req.taskId).currentCandidateId, corrected.candidate.id);
  const missingToken = await hub.api('/api/actions/candidate.decide', { id: corrected.candidate.id, decision: 'accept' }, false);
  assert.equal(missingToken.statusCode, 401);
  const forbiddenRelease = await hub.api('/api/actions/release.observe', { projectId }, false);
  assert.equal(forbiddenRelease.statusCode, 401);
  const checked = await post(hub, 'candidate.verify', { id: corrected.candidate.id });
  assert.equal(checked.gate.status, 'ready');
  const backup = await hub.api('/api/backup');
  assert.equal(backup.statusCode, 200);
  assert.equal(backup.json().schemaVersion, 8);
  const restored = emptyState();
  restoreBackup(restored, backup.json());
  assert.equal(restored.intakeRequests.find((item) => item.id === req.id).restored, true);
  assert.equal(restored.intakeRequests.find((item) => item.id === req.id).state, 'paused');
  assert.equal(restored.evidence.length, good.evidence.length);
  assert.equal(restored.attachments.length, good.attachments.length);
  const result = await post(hub, 'candidate.decide', { id: corrected.candidate.id, decision: 'accept',
    expectedGateDigest: checked.gate.digest, reason: '此项测试验证真正的所有者接受入口' });
  assert.equal(result.status, 'accepted');
  assert.equal((await view(hub)).items.find((item) => item.id === req.id).state, 'accepted');
  assert.deepEqual((await hub.store.read()).releases, []);
  const readOnlyHub = await h.restart(undefined, true);
  const readOnly = await view(readOnlyHub);
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.items.find((item) => item.id === req.id).state, 'accepted');
  assert.equal((await readOnlyHub.api('/api/attachments/' + failFile.id)).body, data.body);
  await post(readOnlyHub, 'intake.submit', { raw: requestText, projectId }, 403);
  await post(readOnlyHub, 'intake.revise', { id: req.id, raw: requestText }, 403);
  const newEvidence = await readOnlyHub.api('/api/evidence/' + failure.id + '/attachments', {
    filename: 'synthetic.txt', contentType: 'text/plain', base64: 'eA==',
  });
  assert.equal(newEvidence.statusCode, 403);
  assert.equal((await readOnlyHub.store.read()).attachments.length, good.attachments.length);
});

test('a claimed dispatch without persisted transport authorization reuses its original ID after restart', async (t) => {
  const h = await setup(t);
  const req = await submit(h.instance);
  await until(h.instance, (state) => state.intakeDispatches.some((row) => row.role === 'executor' && row.status === 'prepared'));
  const { result: original } = await h.instance.store.mutate((state) => claimIntakeDispatch(state, h.instance.config));
  assert.equal(original.sendAuthorizedAt, null);
  const sent = [];
  const lookups = [];
  const resumed = await h.restart((adapter) => ({
    send(dispatch) {
      sent.push(dispatch);
      return adapter.send(dispatch);
    },
    lookup(dispatch) {
      lookups.push(dispatch);
      return adapter.lookup(dispatch);
    },
  }));
  await resumed.intake.tick();
  const waiting = (await resumed.store.read()).intakeDispatches.find((row) => row.id === original.id);
  assert.equal(waiting.status, 'prepared');
  assert.equal(waiting.transportStatus, 'not_sent');
  assert.deepEqual(sent, []);
  assert.deepEqual(lookups, []);
  assert.equal((await view(resumed)).items.find((row) => row.id === req.id).recoveries[0].status, 'not_sent');

  await resumed.store.mutate((state) => {
    state.intakeDispatches.find((row) => row.id === original.id).nextAttemptAt = new Date(0).toISOString();
  });
  await resumed.intake.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, original.id);
  assert.equal(sent[0].binding.attemptId, original.binding.attemptId);
  assert.equal(sent[0].sendCount, 2);
  assert.ok(Number.isFinite(Date.parse(sent[0].sendAuthorizedAt)));
  assert.equal((await resumed.store.read()).intakeDispatches.filter((row) => row.role === 'executor').length, 1);
});

test('legacy or already authorized sends with no correlated receipt remain locked after restart', async (t) => {
  for (const kind of ['legacy', 'authorized']) await t.test(kind, async (subtest) => {
    const h = await setup(subtest);
    const req = await submit(h.instance);
    await until(h.instance, (state) => state.intakeDispatches.some((row) => row.role === 'executor' && row.status === 'prepared'));
    const { result: original } = await h.instance.store.mutate((state) => {
      const dispatch = claimIntakeDispatch(state, h.instance.config);
      if (kind === 'authorized') return authorizeIntakeDispatch(state, h.instance.config, dispatch.id);
      delete state.intakeDispatches.find((row) => row.id === dispatch.id).sendAuthorizedAt;
      return dispatch;
    });
    const lookedUp = [];
    const resumed = await h.restart((adapter) => ({
      send: (dispatch) => { assert.fail('unexpected write dispatch ' + dispatch.id); },
      lookup(dispatch) {
        lookedUp.push(dispatch.id);
        return adapter.lookup(dispatch);
      },
    }));
    await resumed.intake.tick();
    const unknown = (await resumed.store.read()).intakeDispatches.find((row) => row.id === original.id);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.sendCount, 1);
    assert.deepEqual(lookedUp, [original.id]);
    assert.equal((await view(resumed)).items.find((row) => row.id === req.id).state, 'uncertain');
    assert.equal((await submit(resumed)).state, 'draft');
  });
});

test('lost send reply reconciles the recorded dispatch and never starts a second writer', async (t) => {
  const sent = [];
  const { instance: hub } = await setup(t, (adapter) => ({
    async send(dispatch) {
      if (dispatch.phase !== 'execute') return adapter.send(dispatch);
      sent.push(dispatch.id);
      const result = await adapter.send(dispatch);
      return sent.length === 1 ? { status: 'unknown' } : result;
    },
    lookup: adapter.lookup,
  }));
  const req = await submit(hub);
  await until(hub, (state) => state.intakeDispatches.some((d) => d.phase === 'execute' && d.status === 'unknown'));
  assert.equal((await view(hub)).items.find((row) => row.id === req.id).state, 'uncertain');
  const state = await until(hub, (state) => state.intakeRequests[0]?.state === 'awaiting_acceptance');
  const writes = state.intakeDispatches.filter((d) => d.phase === 'execute');
  assert.equal(writes.length, 2);
  assert.equal(new Set(sent).size, 2);
  assert.deepEqual(writes.map((d) => d.sendCount), [1, 1]);
});

test('unknown transport keeps the old writer reserved across requirement revisions', async (t) => {
  let writes = 0;
  const { instance: hub } = await setup(t, (adapter) => ({
    async send(dispatch) {
      if (dispatch.phase !== 'execute') return adapter.send(dispatch);
      writes++;
      return { status: 'unknown' };
    },
    lookup: adapter.lookup,
  }));
  const req = await submit(hub);
  const uncertain = await until(hub, (state) => state.intakeDispatches.some((d) => d.phase === 'execute' && d.status === 'unknown'));
  const prior = uncertain.intakeDispatches.find((d) => d.phase === 'execute');
  for (let i = 0; i < 4; i++) await hub.intake.tick();
  assert.equal(writes, 1);
  const revised = await post(hub, 'intake.revise', { id: req.id, raw: '调课后旧课还在，别动 B 班' });
  assert.equal(revised.requirementVersion, 2);
  assert.equal(revised.state, 'uncertain');
  assert.match(revised.reason, /等原执行者的退出回执/);
  const pending = await submit(hub);
  assert.equal(pending.state, 'draft');
  await hub.store.mutate((state) => saveIntakeReceipt(state, hub.config, prior.id,
    { id: 'late-executor', binding: prior.binding, result: { exited: true, scopeOk: true } }));
  await hub.intake.tick();
  const after = await hub.store.read();
  assert.equal(after.intakeReceipts.find((row) => row.externalId === 'late-executor').status, 'stale');
  assert.equal(after.candidates.length, 0);
  assert.equal(writes, 1);
  assert.equal((await view(hub)).items.find((row) => row.id === req.id).state, 'draft');
});

test('busy controller leaves failure receipts and evidence durable across a PGlite restart', async (t) => {
  const h = await setup(t, (adapter) => ({
    send: (dispatch) => dispatch.phase === 'review_result' ? { status: 'busy' } : adapter.send(dispatch),
    lookup: adapter.lookup,
  }));
  const req = await submit(h.instance);
  const held = await until(h.instance, (state) => state.intakeDispatches.some((d) => d.phase === 'review_result' && d.transportStatus === 'busy'));
  const notify = held.intakeDispatches.find((d) => d.phase === 'review_result');
  assert.equal(held.intakeRequests[0].retryCount, 0);
  assert.equal(held.evidence.filter((item) => item.result === 'fail').length, 1);
  assert.equal(held.attachments.length, 5);
  assert(held.intakeReceipts.some((receipt) => receipt.dispatchId !== notify.id && receipt.result.checks));
  const reopened = await h.restart();
  await delay(800);
  const final = await until(reopened, (state) => state.intakeRequests.find((r) => r.id === req.id)?.state === 'awaiting_acceptance');
  assert.equal(final.intakeRequests[0].retryCount, 1);
  assert.equal(final.intakeRequests[0].attempts.length, 2);
  assert.equal(final.intakeDispatches.find((d) => d.id === notify.id).sendCount, 2);
  assert.equal(final.evidence.filter((item) => item.result === 'fail').length, 1);
});

test('an untested core check blocks repair and cannot become ready from an owner observation', async (t) => {
  const { instance: hub } = await setup(t, (adapter) => ({
    async send(dispatch) {
      const value = await adapter.send(dispatch);
      if (dispatch.phase === 'review') value.receipt.result.checks.pop();
      return value;
    },
    lookup: adapter.lookup,
  }));
  const req = await submit(hub);
  const state = await until(hub, (state) => state.intakeRequests[0]?.state === 'paused');
  const row = state.intakeRequests[0];
  assert.equal(row.retryCount, 0);
  assert.equal(row.attempts[0].review, 'not_run');
  const candidate = state.candidates.find((item) => item.id === row.candidateId);
  const lastCriterion = state.tasks.find((task) => task.id === req.taskId).criteria.at(-1);
  const manual = await hub.api('/api/actions/evidence.add', {
    candidateId: candidate.id, criterion: lastCriterion, result: 'pass', notes: 'must not satisfy independent review',
  });
  assert(manual.statusCode === 200 || manual.statusCode === 409);
  const checked = await post(hub, 'candidate.verify', { id: candidate.id });
  assert.notEqual(checked.gate.status, 'ready');
  await post(hub, 'candidate.decide', { id: candidate.id, decision: 'accept', expectedGateDigest: checked.gate.digest,
    reason: '缺独立复查证据，不能通过' }, 409);
});

test('a second failing independent review never queues a third attempt', async (t) => {
  const { instance: hub } = await setup(t, (adapter) => ({
    async send(dispatch) {
      const value = await adapter.send(dispatch);
      if (dispatch.phase === 'review' && dispatch.binding.revision > 1) {
        const check = value.receipt.result.checks.find((item) => item.criterion.includes('B 班'));
        check.status = 'fail';
        check.evidence = '合成第二轮故障\n预期 B 班不变\n实际 B 班缺失';
      }
      return value;
    },
    lookup: adapter.lookup,
  }));
  await submit(hub);
  const state = await until(hub, (snapshot) => snapshot.intakeRequests[0]?.state === 'paused');
  assert.equal(state.intakeRequests[0].retryCount, 1);
  assert.equal(state.intakeRequests[0].attempts.length, 2);
  assert.deepEqual(state.intakeRequests[0].attempts.map((item) => item.review), ['fail', 'fail']);
  assert.equal(state.releases.length, 0);
});

test('a busy lookup cannot resend a previously delivered write assignment', async (t) => {
  let writes = 0;
  const { instance: hub } = await setup(t, (adapter) => ({
    async send(dispatch) {
      if (dispatch.phase !== 'execute') return adapter.send(dispatch);
      writes++;
      await adapter.send(dispatch);
      return { status: 'sent', externalRef: dispatch.id };
    },
    lookup: (dispatch) => dispatch.phase === 'execute' ? { status: 'busy' } : adapter.lookup(dispatch),
  }));
  await submit(hub);
  const delivered = await until(hub, (state) => state.intakeDispatches.some((row) => row.phase === 'execute' && row.status === 'sent'));
  const prior = delivered.intakeDispatches.find((row) => row.phase === 'execute');
  for (let i = 0; i < 4; i++) await hub.intake.tick();
  const current = (await hub.store.read()).intakeDispatches.find((row) => row.id === prior.id);
  assert.equal(current.status, 'sent');
  assert.equal(current.externalRef, prior.id);
  assert.equal(current.sendCount, 1);
  assert.equal(writes, 1);
});

test('restart records a live writer once and only its original result can become a candidate', async (t) => {
  let writes = 0;
  let writerResult;
  const previous = await setup(t, (adapter) => ({
    async send(dispatch) {
      if (dispatch.phase !== 'execute') return adapter.send(dispatch);
      writes++;
      writerResult = await adapter.send(dispatch);
      return { status: 'sent', externalRef: writerResult.externalRef };
    },
    lookup: adapter.lookup,
  }));
  const task = await submit(previous.instance);
  const before = await until(previous.instance, (state) =>
    state.intakeDispatches.some((row) => row.phase === 'execute' && row.status === 'sent'));
  const original = before.intakeDispatches.find((row) => row.phase === 'execute');
  assert.deepEqual((await view(previous.instance)).items[0].recoveries, []);

  let outcome = { status: 'sent', externalRef: original.externalRef, activity: 'active' };
  const resumed = await previous.restart((adapter) => ({
    send(dispatch) {
      if (dispatch.phase === 'execute') writes++;
      return adapter.send(dispatch);
    },
    lookup: (dispatch) => dispatch.id === original.id ? outcome : adapter.lookup(dispatch),
  }));
  for (let repeat = 0; repeat < 4; repeat++) await resumed.intake.tick();
  const waiting = (await view(resumed)).items.find((item) => item.id === task.id);
  assert.equal(waiting.state, 'working');
  assert.match(waiting.reason, /保留写入锁/);
  assert.deepEqual(waiting.recoveries.map((event) => event.status), ['active']);
  assert.equal(waiting.recoveries[0].dispatchId, original.id);
  assert.equal(waiting.recoveries[0].turnId, original.externalRef);
  assert.equal(waiting.recoveries[0].attemptId, original.binding.attemptId);

  assert.equal((await submit(resumed)).state, 'draft');
  outcome = { ...writerResult, externalRef: 'a-different-turn' };
  await resumed.intake.tick();
  outcome = { status: 'not_sent' };
  await resumed.intake.tick();
  const wrongResult = await resumed.store.read();
  const writer = wrongResult.intakeDispatches.find((row) => row.id === original.id);
  assert.equal(writer.status, 'unknown');
  assert.equal(writer.externalRef, original.externalRef);
  assert.equal(writer.sendCount, 1);
  assert.equal(wrongResult.candidates.length, 0);
  assert.equal(wrongResult.evidence.length, 0);
  assert.equal(writes, 1);

  outcome = writerResult;
  await resumed.intake.tick();
  await resumed.intake.tick();
  const recovered = await resumed.store.read();
  const item = (await view(resumed)).items.find((row) => row.id === task.id);
  assert.equal(item.state, 'reviewing');
  assert.deepEqual(item.recoveries.map((event) => event.status), ['active', 'uncertain', 'receipt_matched', 'exit_confirmed']);
  assert(item.recoveries.every((event) => event.turnId === original.externalRef));
  assert.equal(recovered.candidates.length, 1);
  assert.equal(recovered.intakeDispatches.find((row) => row.id === original.id).sendCount, 1);
  assert.equal(writes, 1);
});

test('a separately correlated exit can release a reserved writer after restart', async (t) => {
  let evidenceId;
  const h = await setup(t, (adapter) => ({
    async send(dispatch) {
      const outcome = await adapter.send(dispatch);
      if (dispatch.phase === 'execute') {
        outcome.receipt.result.exited = false;
        evidenceId = outcome.receipt.id;
      }
      return outcome;
    },
    lookup: adapter.lookup,
  }));
  await submit(h.instance);
  const held = await until(h.instance, (state) => state.intakeRequests[0]?.state === 'paused');
  const original = held.intakeDispatches.find((row) => row.phase === 'execute');
  assert.equal(original.status, 'received');
  assert.equal(original.exitVerified, false);
  assert.deepEqual(held.candidates, []);
  let confirmExit = false;
  const reopened = await h.restart((adapter) => ({
    send: adapter.send,
    async lookup(dispatch) {
      if (dispatch.id !== original.id) return adapter.lookup(dispatch);
      if (!confirmExit) return { status: 'not_sent' };
      return { status: 'sent', receipt: {
        id: evidenceId + '-exit', binding: dispatch.binding, result: { exited: true },
      } };
    },
  }));
  await reopened.intake.tick();
  const pending = (await reopened.store.read()).intakeDispatches.find((row) => row.id === original.id);
  assert.equal(pending.status, 'received');
  assert.equal(pending.sendCount, 1);
  assert.equal(pending.exitVerified, false);
  confirmExit = true;
  await reopened.intake.tick();
  const recovered = await reopened.store.read();
  const released = recovered.intakeDispatches.find((row) => row.id === original.id);
  assert.equal(released.exitVerified, true);
  assert.equal(released.sendCount, 1);
  assert(recovered.intakeReceipts.some((row) => row.externalId === evidenceId + '-exit'));
});

test('the automatic worker verifies before replacing once, and restores replacement targets on restart', async (t) => {
  const executions = [];
  const activations = [];
  let ready = false;
  let probes = 0;
  const hold = { reason: '原 Codex 工具进程尚未确认退出。' };
  const targets = { controller: 'fixture-controller-session', executor: 'automatic-test-executor', reviewer: 'automatic-test-reviewer' };
  const transport = (adapter) => ({
    send(dispatch) {
      if (dispatch.role !== 'executor') return adapter.send(dispatch);
      executions.push({ id: dispatch.id, target: dispatch.target });
      return { status: 'sent', externalRef: dispatch.target + '-turn' };
    },
    lookup(dispatch) {
      return dispatch.role === 'executor' ? { status: 'unknown', externalRef: dispatch.externalRef } : adapter.lookup(dispatch);
    },
  });
  const recovery = {
    checkIntervalMs: 0,
    async check(dispatch) {
      probes++;
      if (!ready) return { state: 'blocked', reason: hold.reason };
      return { state: 'ready', newTargets: targets, proof: {
        threadId: dispatch.target, historyStatus: 'interrupted', processTreeExited: true,
        archivedSha256: 'a'.repeat(64), checkedAt: new Date().toISOString(),
      } };
    },
    async activated(newTargets) { activations.push(newTargets); },
  };
  const h = await setup(t, transport, recovery);
  const row = await submit(h.instance);
  const first = await until(h.instance, (state) =>
    state.intakeDispatches.some((dispatch) => dispatch.role === 'executor' && dispatch.status === 'sent'));
  const original = first.intakeDispatches.find((dispatch) => dispatch.role === 'executor');
  const restarted = await h.restart(transport);
  await restarted.intake.tick();
  await restarted.intake.tick();
  const held = (await view(restarted)).items[0];
  assert.equal(held.state, 'uncertain');
  assert.equal(held.recoveryBlocker, hold.reason);
  assert.match(held.reason, /保留写入锁/);
  assert.deepEqual(held.recoveries.map((event) => event.status), ['uncertain']);
  assert.equal(probes, 2);
  assert.equal(executions.length, 1);
  assert.equal((await restarted.store.read()).candidates.length, 0);
  await post(restarted, 'intake.recover', { taskId: row.taskId }, 404);

  ready = true;
  await restarted.intake.tick();
  const queued = await restarted.store.read();
  assert.equal(queued.intakeRequests[0].taskId, row.taskId);
  assert.equal(queued.intakeRequests[0].requirementVersion, 1);
  assert.equal(queued.intakeRequests[0].attempts.length, 2);
  assert.equal(queued.intakeRequests[0].attempts[1].binding.revision, 2);
  assert.equal(queued.candidates.length, 0);
  assert.equal(executions.length, 1);
  const closed = queued.intakeDispatches.find((dispatch) => dispatch.id === original.id);
  assert.equal(closed.status, 'interrupted');
  assert.equal(closed.sendCount, 1);
  assert.deepEqual(closed.interruption.replacementTargets, targets);
  assert.deepEqual(closed.recovery.map((event) => event.status), ['uncertain', 'exit_confirmed', 'attempt_reopened']);

  const resumed = await h.restart(transport);
  assert.deepEqual(resumed.config.targets, targets);
  const sent = await until(resumed, (state) => state.intakeDispatches.some((dispatch) =>
    dispatch.role === 'executor' && dispatch.target === targets.executor && dispatch.status === 'sent'));
  assert.equal(activations.length, 1);
  assert.deepEqual(activations[0], targets);
  assert.equal(executions.length, 2);
  assert.notEqual(executions[0].id, executions[1].id);
  assert.equal(sent.candidates.length, 0);

  await resumed.intake.tick();
  await resumed.intake.tick();
  const second = (await view(resumed)).items[0];
  assert.equal(second.state, 'uncertain');
  assert.match(second.recoveryBlocker, /已自动新开过一次尝试/);
  assert.equal(probes, 3);
  assert.equal(executions.length, 2);
  assert.equal((await resumed.store.read()).intakeRequests[0].attempts.length, 2);
});
