import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAttachmentStore } from '../src/attachments.mjs';
import { canReplaceCodexRun, interruptCodexRuns, invalidateCodexContinuations } from '../src/codex-jobs.mjs';
import { applyAction } from '../src/core.mjs';
import { createApp } from '../src/server.mjs';
import { createStore, digest, emptyState, exportBackup, restoreBackup } from '../src/store.mjs';

test('reconciling a legacy managed handoff retains evidence without replacing current manual review', () => {
  const state = emptyState();
  const owner = { name: 'owner' };
  const worker = { name: 'codex_worker' };
  const options = { codexEnabled: true };
  const act = (name, data, actor = owner, extra = {}) => applyAction(state, name, data, actor, { ...options, ...extra });
  const project = act('project.create', { name: '两份旧交接的合成工作区' });
  const task = act('task.create', { projectId: project.id, title: '复核交付', criteria: ['结果明确'], baselineRef: 'a'.repeat(40) });
  act('task.confirm', { id: task.id, expectedRevision: 1 });
  const old = act('handoff.create', { taskId: task.id });
  const current = act('handoff.create', { taskId: task.id });
  const run = act('codex.start', { taskId: task.id, expectedRevision: 1 });
  // Equivalent to a prior-version run interrupted before a newer handoff was created.
  Object.assign(run, { handoffId: old.id, status: 'interrupted' });
  const report = (handoff, reportId, commit) => ({
    projectId: project.id, taskId: task.id, handoffId: handoff.id, revision: handoff.revision, inputDigest: handoff.inputDigest,
    reportId, summary: '合成交付', artifact: { kind: 'git_commit', commit },
  });
  const manual = act('delivery.receive', report(current, 'manual-review', 'b'.repeat(40)));
  assert.ok(manual.candidateId);
  act('codex.resume', { id: run.id }, owner, { stoppedVerified: true, verifiedAttempt: run.attempt, verifiedStatus: 'interrupted' });
  const claim = act('codex.claim', { id: run.id }, worker);
  const commit = 'c'.repeat(40);
  const delivery = act('delivery.submit', report(old, run.reportId, commit),
    { name: 'agent', id: claim.grant.id, handoffId: old.id, reportId: run.reportId });
  const finished = act('codex.finish', { id: run.id, attempt: run.attempt, verification: {
    deliveryId: delivery.id, commit, changedFiles: ['sample.test.mjs'], tests: { passed: 1, total: 1, exitCode: 0 }, exit: null,
  } }, worker);
  assert.equal(finished.status, 'succeeded');
  assert.notEqual(finished.candidateId, manual.candidateId);
  assert.equal(task.currentCandidateId, manual.candidateId);
  assert.ok(state.candidates.every(candidate => candidate.status === 'pending'));
});

test('managed delivery recovers after a lost acknowledgement and queues only an approved dependent task', async () => {
  const store = await createStore({ directory: 'memory://' });
  let executions = 0;
  let submissions = 0;
  let producer;
  const host = '127.0.0.1:4180';
  const ownerHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
  const commit = 'b'.repeat(40);
  const executor = {
    available: true,
    inspect: async (handoff) => ({ baseline: handoff.baselineRef, files: ['test.test.mjs'] }),
    verifyStopped: async () => true,
    async execute({ run, handoff, grant, onStep, findDelivery }) {
      executions++;
      await onStep({ phase: 'verifying' });
      let delivery = await findDelivery(handoff.id, run.reportId);
      if (!delivery) {
        submissions++;
        const payload = { projectId: handoff.projectId, taskId: handoff.taskId, handoffId: handoff.id, inputDigest: handoff.inputDigest,
          revision: handoff.revision, reportId: run.reportId, summary: '合成运行', artifact: { kind: 'git_commit', commit } };
        const submit = (body) => producer.inject({ method: 'POST', url: `/api/agent/projects/${handoff.projectId}/handoffs/${handoff.id}/deliveries`,
          headers: { host, authorization: `Bearer ${grant.token}` }, payload: body });
        assert.equal((await submit({ ...payload, reportId: 'outside-scope' })).statusCode, 409);
        const first = await submit(payload);
        assert.equal(first.statusCode, 200, first.body);
        const second = await submit(payload);
        assert.equal(first.json().deliveryId, second.json().deliveryId);
        assert.equal(second.json().duplicate, true);
        throw Object.assign(new Error('演练丢失回执'), { name: 'CodexRunError' });
      }
      const tests = { passed: 2, total: 2, failed: 0, skipped: 0, cancelled: 0, todo: 0, exitCode: 0, command: 'node --test', summary: '2/2' };
      const checkResult = { checkId: 'managed-node-tests-v1', commit, status: 'passed', tests, reason: '' };
      await onStep({ checkResult });
      await onStep({ checkResult });
      await assert.rejects(onStep({ checkResult: { ...checkResult, reason: '更改同次尝试的检查' } }), { statusCode: 409 });
      return { deliveryId: delivery.id, commit, changedFiles: ['test.test.mjs'],
        tests, exit: null, reconciled: true };
    },
  };
  const created = createApp({ store, ownerCode: 'synthetic-codex-job', codexExecutor: executor, runWorker: false });
  producer = created.app;
  const action = async (name, payload, expected = 200) => {
    const response = await producer.inject({ method: 'POST', url: `/api/actions/${name}`, headers: ownerHeaders, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json().result;
  };
  try {
    const login = await producer.inject({ method: 'POST', url: '/api/session', headers: ownerHeaders, payload: { code: 'synthetic-codex-job' } });
    ownerHeaders.cookie = login.headers['set-cookie'].split(';')[0];
    const project = await action('project.create', { name: '合成计划' });
    const first = await action('task.create', { projectId: project.id, title: '第一项', criteria: ['测试通过'], baselineRef: 'a'.repeat(40) });
    const second = await action('task.create', { projectId: project.id, title: '第二项', criteria: ['验收通过'] });
    for (const task of [first, second]) await action('task.confirm', { id: task.id, expectedRevision: 1 });
    await action('project.plan.save', { projectId: project.id, goal: '处理 CSV', inScope: '本机', expectedRevision: 0,
      milestones: [{ title: '第一阶段', tasks: [{ taskId: first.id }, { taskId: second.id, dependsOn: [first.id] }] }] });
    await action('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
    await action('codex.start', { taskId: second.id, expectedRevision: 1 }, 409);
    const run = await action('codex.start', { taskId: first.id, expectedRevision: 1, nextTaskId: second.id });
    await action('handoff.create', { taskId: first.id }, 409);
    assert.equal((await action('codex.start', { taskId: first.id, expectedRevision: 1 })).id, run.id);
    await action('codex.claim', { id: run.id }, 404);
    await created.codex.tick();
    let state = await store.read();
    assert.equal(state.codexRuns[0].status, 'failed');
    assert.equal(state.deliveries.length, 1);
    assert.equal(state.candidates.length, 0);
    assert(state.grants[0].revokedAt);
    await action('candidate.create', { deliveryId: state.deliveries[0].id }, 409);
    await store.mutate(interruptCodexRuns);
    await action('codex.resume', { id: run.id });
    await created.codex.tick();
    state = await store.read();
    assert.equal(executions, 2);
    assert.equal(submissions, 1);
    assert.equal(state.codexRuns[0].status, 'succeeded');
    assert.equal(state.codexRuns[0].verification.reconciled, true);
    assert.equal(state.codexRuns[0].checkResults.length, 1);
    assert.equal(state.codexRuns[0].checkResults[0].source, 'local_codex_verifier');
    assert.equal(state.codexRuns[0].checkResults[0].attempt, 2);
    const restoredPending = emptyState();
    restoreBackup(restoredPending, exportBackup(state));
    assert.equal(restoredPending.codexRuns[0].followThrough.status, 'blocked');
    const { id, gate } = state.candidates[0];
    await action('candidate.decide', { id, expectedGateDigest: gate.digest, decision: 'accept', reason: '测试确认' }, 409);
    await action('evidence.add', { candidateId: id, criterion: '测试通过', notes: '已核对', result: 'pass' });
    state = await store.read();
    await action('candidate.decide', { id, expectedGateDigest: state.candidates[0].gate.digest, decision: 'accept', reason: '测试确认' });
    state = await store.read();
    assert.equal(state.codexRuns.length, 2);
    assert.equal(state.codexRuns[0].followThrough.runId, state.codexRuns[1].id);
    assert.deepEqual(state.codexRuns[1].continuation, { sourceRunId: run.id, sourceTaskId: first.id, sourceTaskRevision: 1,
      sourceCandidateId: id, sourceDecisionId: state.candidates[0].decisions.at(-1).id, sourceGateDigest: state.candidates[0].gate.digest, planRevision: 1 });
    assert.equal(state.handoffs.find((item) => item.id === state.codexRuns[1].handoffId).baselineRef, commit);
    const restarted = structuredClone(state);
    interruptCodexRuns(restarted);
    assert.equal(restarted.codexRuns[1].status, 'interrupted');
    restarted.projects[0].planning.active.revision++;
    assert.deepEqual(invalidateCodexContinuations(restarted), [restarted.codexRuns[1].id]);
    assert.equal(restarted.codexRuns[1].status, 'stale');
    assert.equal(canReplaceCodexRun(restarted, restarted.codexRuns[1]), true);
    const backup = exportBackup(state);
    assert.equal(backup.schemaVersion, 7);
    const restored = emptyState();
    restoreBackup(restored, backup);
    assert.equal(restored.codexRuns[0].verification.commit, commit);
    assert.deepEqual(restored.codexRuns[0].checkResults, state.codexRuns[0].checkResults);
    assert.equal(restored.codexRuns[1].status, 'stale');
    assert.equal(restored.codexRuns[0].followThrough.status, 'blocked');
    assert.deepEqual(restored.grants, []);

    for (const change of [
      { source: 'owner_observation' }, { environment: 'other' }, { runId: state.codexRuns[1].id },
      { attempt: state.codexRuns[0].attempt + 1 }, { attempt: 1 }, { commit: 'e'.repeat(40) },
    ]) {
      const tampered = structuredClone(backup);
      Object.assign(tampered.state.codexRuns[0].checkResults[0], change);
      tampered.sha256 = digest({ state: tampered.state, files: tampered.files });
      assert.throws(() => restoreBackup(emptyState(), tampered), /Codex 检查的来源、运行尝试或实际证明不匹配/);
    }
    assert.throws(() => restoreBackup(emptyState(), { ...backup, schemaVersion: 5 }), /旧版备份不含受管检查回执/);

    const legacy = structuredClone(backup.state);
    const [legacySource, legacySuccessor] = legacy.codexRuns;
    delete legacySource.checkResults;
    delete legacySuccessor.continuation;
    const legacyHome = emptyState();
    restoreBackup(legacyHome, { schemaVersion: 5, state: legacy, files: [], sha256: digest({ state: legacy, files: [] }) });
    assert.equal(legacyHome.codexRuns[0].status, 'succeeded');
    assert.equal(legacyHome.codexRuns[0].checkResults, undefined);
    assert.equal(legacyHome.codexRuns[0].followThrough.status, 'blocked');
    assert.match(legacyHome.codexRuns[1].reason, /缺少上游验收授权快照/);
    assert.equal(legacyHome.codexRuns[1].status, 'stale');

    const owner = { name: 'owner' };
    const worker = { name: 'codex_worker' };
    const enabled = { codexEnabled: true };
    assert.throws(() => applyAction(legacy, 'codex.claim', { id: legacySuccessor.id }, worker, enabled), /缺少上游验收授权快照/);
    legacySuccessor.status = 'interrupted';
    assert.throws(() => applyAction(legacy, 'codex.resume', { id: legacySuccessor.id }, owner, {
      ...enabled, stoppedVerified: true, verifiedAttempt: 0, verifiedStatus: 'interrupted',
    }), /缺少上游验收授权快照/);
    legacySuccessor.status = 'queued';
    interruptCodexRuns(legacy);
    assert.equal(legacySuccessor.status, 'stale');
    assert.equal(legacySuccessor.attempt, 0);
    assert.equal(legacySource.status, 'succeeded');
    assert.equal(legacySource.followThrough.status, 'blocked');
    assert.equal(canReplaceCodexRun(legacy, legacySuccessor), true);

    const restart = { taskId: second.id, expectedRevision: 1, handoffId: legacySuccessor.handoffId };
    assert.throws(() => applyAction(legacy, 'codex.start', restart, owner, {
      ...enabled, continuation: state.codexRuns[1].continuation,
    }), /历史接续无法直接续用/);
    const noPlan = structuredClone(legacy);
    delete noPlan.projects[0].planning.active;
    assert.throws(() => applyAction(noPlan, 'codex.start', restart, owner, enabled), /历史接续无法直接续用/);
    for (const effect of [{ uncertain: true }, { attempt: 1 }, { pid: 123 }, { grantId: 'old' }, { deliveryId: 'old' }]) {
      const unsafe = structuredClone(legacy);
      Object.assign(unsafe.codexRuns[1], effect);
      assert.equal(canReplaceCodexRun(unsafe, unsafe.codexRuns[1]), false);
      assert.throws(() => applyAction(unsafe, 'codex.start', restart, owner, enabled), /历史接续无法直接续用/);
    }
    const unconfirmedProcess = structuredClone(legacy);
    unconfirmedProcess.codexRuns.push({ id: 'unconfirmed-process', uncertain: true });
    assert.equal(canReplaceCodexRun(unconfirmedProcess, unconfirmedProcess.codexRuns[1]), false);
    assert.throws(() => applyAction(unconfirmedProcess, 'codex.start', restart, owner, enabled), /历史接续无法直接续用/);
    const recordedDirection = structuredClone(legacy);
    recordedDirection.directionReports.push({ handoffId: legacySuccessor.handoffId, reportId: `${legacySuccessor.reportId}-direction-1` });
    assert.equal(canReplaceCodexRun(recordedDirection, recordedDirection.codexRuns[1]), false);
    const manual = applyAction(legacy, 'codex.start', restart, owner, enabled);
    assert.notEqual(manual.id, legacySuccessor.id);
    assert.notEqual(manual.handoffId, legacySuccessor.handoffId);
    assert.equal(manual.continuation, undefined);
    assert.equal(legacySource.followThrough.runId, legacySuccessor.id);
    assert.equal(applyAction(legacy, 'codex.start', restart, owner, enabled).id, manual.id);
    assert.equal(legacy.codexRuns.length, 3);

    const plan = { projectId: project.id, goal: '优化同一 CSV 入口', inScope: '本机和合成数据', expectedRevision: 1,
      milestones: [{ title: '第一阶段', tasks: [{ taskId: first.id }, { taskId: second.id, dependsOn: [first.id] }] }] };
    await action('project.plan.save', plan);
    assert.equal((await store.read()).codexRuns[1].status, 'queued');
    await action('project.plan.approve', { projectId: project.id, expectedRevision: 2 });
    await created.codex.tick();
    state = await store.read();
    assert.equal(state.codexRuns[1].status, 'stale');
    assert.equal(state.codexRuns[0].followThrough.status, 'blocked');
    assert.equal(state.codexRuns[1].attempt, 0);
    assert.equal(state.grants.some((grant) => grant.codexRunId === state.codexRuns[1].id), false);
    assert.equal(executions, 2);
  } finally {
    await producer.close();
    await store.close();
  }
});

test('automatic successor verifies the upstream attachment before claim and revokes a previously granted run on changed plan', async (t) => {
  const root = await realpath(tmpdir());
  const temporary = await realpath(await mkdtemp(join(root, 'devhub-continue-evidence-')));
  const store = await createStore({ directory: 'memory://' });
  const attachmentStore = createAttachmentStore(temporary);
  const host = '127.0.0.1:4180';
  const ownerHeaders = { host, origin: `http://${host}`, 'x-devhub-request': '1' };
  const commit = 'c'.repeat(40);
  const { promise: successorStarted, resolve: started } = Promise.withResolvers();
  let executions = 0;
  const executor = {
    available: true,
    async inspect(handoff) { return { baseline: handoff.baselineRef, files: ['test.test.mjs'] }; },
    async verifyStopped() { return true; },
    async execute({ run, handoff, grant, signal, onStep }) {
      executions++;
      if (run.continuation) {
        await onStep({ phase: 'running', pid: process.pid });
        started({ grant, handoff });
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', resolve, { once: true });
        });
        signal.throwIfAborted();
      }
      const result = await app.inject({ method: 'POST', url: `/api/agent/projects/${handoff.projectId}/handoffs/${handoff.id}/deliveries`,
        headers: { host, authorization: `Bearer ${grant.token}` }, payload: { projectId: handoff.projectId, taskId: handoff.taskId,
          handoffId: handoff.id, inputDigest: handoff.inputDigest, revision: handoff.revision, reportId: run.reportId, summary: '合成运行',
          artifact: { kind: 'git_commit', commit } } });
      assert.equal(result.statusCode, 200, result.body);
      return { deliveryId: result.json().deliveryId, commit, changedFiles: ['test.test.mjs'],
        tests: { passed: 1, total: 1, exitCode: 0, command: 'node --test', summary: '1/1' } };
    },
  };
  const { app, codex } = createApp({ store, ownerCode: 'synthetic-attachment-job', codexExecutor: executor, runWorker: false, attachmentStore });
  t.after(async () => {
    await app.close();
    await store.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const login = await app.inject({ method: 'POST', url: '/api/session', headers: ownerHeaders, payload: { code: 'synthetic-attachment-job' } });
  ownerHeaders.cookie = login.headers['set-cookie'].split(';')[0];
  const action = async (name, payload, expected = 200) => {
    const response = await app.inject({ method: 'POST', url: `/api/actions/${name}`, headers: ownerHeaders, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json().result;
  };
  const project = await action('project.create', { name: '合成接续附件' });
  const first = await action('task.create', { projectId: project.id, title: '上游', criteria: ['人工附件'], baselineRef: 'a'.repeat(40),
    criterionRules: [{ criterion: '人工附件', source: 'owner_observation', environment: 'demo', requiresAttachment: true }] });
  const second = await action('task.create', { projectId: project.id, title: '下游', criteria: ['人工观察'] });
  for (const task of [first, second]) await action('task.confirm', { id: task.id, expectedRevision: 1 });
  const milestones = [{ title: '合成任务', tasks: [{ taskId: first.id }, { taskId: second.id, dependsOn: [first.id] }] }];
  await action('project.plan.save', { projectId: project.id, goal: '第一版', inScope: '合成输入', expectedRevision: 0, milestones });
  await action('project.plan.approve', { projectId: project.id, expectedRevision: 1 });
  const firstRun = await action('codex.start', { taskId: first.id, expectedRevision: 1, nextTaskId: second.id });
  await codex.tick();
  let current = await store.read();
  const candidate = current.candidates.find((item) => item.id === current.codexRuns.find((run) => run.id === firstRun.id).candidateId);
  const proof = await action('evidence.add', { candidateId: candidate.id, criterion: '人工附件', notes: '实际观察', environment: 'demo', result: 'pass' });
  const contents = Buffer.from('synthetic upstream evidence');
  const upload = await app.inject({ method: 'POST', url: `/api/evidence/${proof.id}/attachments`, headers: ownerHeaders, payload: {
    filename: 'upstream.txt', contentType: 'text/plain', base64: contents.toString('base64'),
  } });
  assert.equal(upload.statusCode, 201, upload.body);
  const attached = upload.json().result;
  const verified = await action('candidate.verify', { id: candidate.id });
  await action('candidate.decide', { id: candidate.id, expectedGateDigest: verified.gate.digest, decision: 'accept', reason: '看到附件' });
  current = await store.read();
  const successor = current.codexRuns.find((item) => item.taskId === second.id);
  assert.equal(successor.status, 'queued');
  const blob = join(temporary, `${attached.id}.blob`);
  await writeFile(blob, Buffer.alloc(contents.length, 65));
  await codex.tick();
  current = await store.read();
  const rejected = current.codexRuns.find((item) => item.id === successor.id);
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.reason, /当前证据无法复核/);
  assert.equal(rejected.attempt, 0);
  assert.equal(current.grants.some((grant) => grant.codexRunId === successor.id), false);
  assert.equal(executions, 1);

  await writeFile(blob, contents);
  await action('codex.resume', { id: successor.id });
  const execution = codex.tick();
  const { grant, handoff } = await Promise.race([successorStarted, execution.then(() => { throw new Error('Expected resumed worker to start.'); })]);
  const getHandoff = () => app.inject({ method: 'GET', url: `/api/agent/projects/${project.id}/handoffs/${handoff.id}`,
    headers: { host, authorization: `Bearer ${grant.token}` } });
  assert.equal((await getHandoff()).statusCode, 200);
  await action('project.plan.save', { projectId: project.id, goal: '新目标', inScope: '新范围', expectedRevision: 1, milestones });
  await action('project.plan.approve', { projectId: project.id, expectedRevision: 2 });
  assert.equal((await getHandoff()).statusCode, 401);
  await execution;
  current = await store.read();
  assert.equal(current.codexRuns.find((item) => item.id === successor.id).status, 'stale');
  assert.equal(current.codexRuns.find((item) => item.id === firstRun.id).status, 'succeeded');
  assert.equal(current.candidates.find((item) => item.id === candidate.id).status, 'accepted');
});

test('local datastore verifies that a saved lock PID is dead before recovery', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'devhub-recover-lock-'));
  const path = join(temporary, 'data');
  try {
    const prior = await createStore({ directory: path });
    await assert.rejects(createStore({ directory: path, recoverStaleLock: true }), /仍存在或无法核对/);
    await prior.close();
    const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
    await once(child, 'exit');
    await writeFile(`${path}.lock`, String(child.pid));
    await assert.rejects(createStore({ directory: path }), /已有实例或上次异常/);
    const recovered = await createStore({ directory: path, recoverStaleLock: true });
    assert.deepEqual((await recovered.read()).codexRuns, []);
    await recovered.close();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
