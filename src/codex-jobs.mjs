import { isDeepStrictEqual } from 'node:util';
import { assertHandoffDependencies, assertTaskDependencies, planningContext } from './planning.mjs';
import { assertActiveHandoff, assertActiveTask, currentHandoffEpoch } from './project-management.mjs';
import { validCodexJobName } from './codex-process-group.mjs';

const active = new Set(['queued', 'running', 'cancelling']);
const executing = new Set(['running', 'cancelling']);
const resumable = new Set(['interrupted', 'failed', 'cancelled']);
const phases = ['preflight', 'launching', 'running', 'verifying', 'reconciling'];
const stamp = () => new Date().toISOString();
const managedTests = 'managed-node-tests-v1';
const checkSource = 'local_codex_verifier';
const checkEnvironment = 'windows-mxc';
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const legacyOriginReason = '旧接续缺少上游验收授权快照，请重新确认任务修订并授权。';

export function interruptCodexRuns(state) {
  for (const run of state.codexRuns) {
    if (run.status !== 'succeeded' && !run.continuation && legacyPredecessor(state, run)) {
      if (run.status !== 'stale' || run.reason !== legacyOriginReason) blockContinuation(state, run, legacyOriginReason);
      continue;
    }
    if (!active.has(run.status)) continue;
    const wasExecuting = executing.has(run.status);
    revokeGrant(state, run);
    update(run, 'interrupted', '上次 QJH DevHub 已退出。先核对进程和已写入的结果，再决定如何继续。');
    run.uncertain = wasExecuting && ['launching', 'running'].includes(run.phase);
    run.finishedAt = stamp();
  }
}

function update(run, status, reason = '') {
  run.status = status;
  run.reason = reason;
  run.updatedAt = stamp();
  return run;
}

function revokeGrant(state, run) {
  const grant = state.grants.find((item) => item.id === run.grantId);
  if (grant) grant.revokedAt ??= stamp();
}

function legacyPredecessor(state, run) {
  return state.codexRuns.find((item) => item.id !== run.id && item.followThrough?.runId === run.id);
}

function isAutomatic(state, run) {
  return Boolean(run.continuation || legacyPredecessor(state, run));
}

export function canReplaceCodexRun(state, run) {
  return run.status === 'stale' && run.attempt === 0 && isAutomatic(state, run) &&
    [run.grantId, run.pid, run.jobName, run.processStartedAt, run.startedAt, run.plan, run.deliveryId, run.candidateId, run.verification].every((value) => value == null) &&
    (run.checkResults === undefined || (Array.isArray(run.checkResults) && run.checkResults.length === 0)) &&
    !state.codexRuns.some((item) => item.uncertain === true) &&
    !state.grants.some((grant) => grant.codexRunId === run.id) &&
    !state.directionReports.some((report) => report.handoffId === run.handoffId && typeof report.reportId === 'string' &&
      report.reportId.startsWith(`${run.reportId}-direction`)) &&
    !state.deliveries.some((delivery) => delivery.handoffId === run.handoffId && delivery.reportId === run.reportId);
}

function blockContinuation(state, run, reason) {
  revokeGrant(state, run);
  run.uncertain ||= executing.has(run.status) && ['launching', 'running'].includes(run.phase);
  const previous = run.continuation
    ? state.codexRuns.find((item) => item.id === run.continuation.sourceRunId)
    : legacyPredecessor(state, run);
  const next = previous?.followThrough;
  if (next?.runId === run.id && next.status === 'queued') Object.assign(next, { status: 'blocked', reason });
  return update(run, 'stale', reason);
}

export function assertCodexContinuation(state, run, evaluate, verifiedAttachmentIds) {
  const origin = run.continuation;
  const blocked = (message) => { throw Object.assign(new Error(message), { statusCode: 409 }); };
  if (!origin) {
    if (run.status !== 'succeeded' && legacyPredecessor(state, run)) blocked(legacyOriginReason);
    return;
  }
  const plan = state.projects.find((item) => item.id === run.projectId)?.planning?.active;
  const task = state.tasks.find((item) => item.id === run.taskId && item.projectId === run.projectId);
  const planned = plan?.milestones.flatMap((item) => item.tasks).find((item) => item.taskId === run.taskId);
  if (plan?.revision !== origin.planRevision || !planned?.dependsOn.includes(origin.sourceTaskId) || task?.revision !== run.revision || task.scopeHold) {
    blocked('项目计划或下游任务已变化，请重新授权接续。');
  }
  const source = state.codexRuns.find((item) => item.id === origin.sourceRunId && item.projectId === run.projectId);
  const sourceTask = state.tasks.find((item) => item.id === origin.sourceTaskId && item.projectId === run.projectId);
  const candidate = state.candidates.find((item) => item.id === origin.sourceCandidateId && item.projectId === run.projectId);
  const handoff = state.handoffs.find((item) => item.id === source?.handoffId);
  const next = source?.followThrough;
  const decision = candidate?.decisions?.at(-1);
  if (source?.status !== 'succeeded' || source.taskId !== origin.sourceTaskId || source.revision !== origin.sourceTaskRevision ||
      source.candidateId !== origin.sourceCandidateId || next?.status !== 'queued' || next.runId !== run.id || next.taskId !== run.taskId ||
      next.revision !== run.revision || next.planRevision !== origin.planRevision ||
      sourceTask?.revision !== origin.sourceTaskRevision || sourceTask.scopeHold || sourceTask.status !== 'accepted' ||
      sourceTask.currentCandidateId !== origin.sourceCandidateId || candidate?.taskId !== sourceTask.id ||
      candidate.revision !== origin.sourceTaskRevision || candidate.status !== 'accepted' || candidate.gate?.status !== 'ready' ||
      candidate.gate.digest !== origin.sourceGateDigest || decision?.id !== origin.sourceDecisionId ||
      decision.decision !== 'accept' || decision.gateDigest !== origin.sourceGateDigest || !handoff) {
    blocked('上游当前验收或原授权已变化，请重新核对接续。');
  }
  assertTaskDependencies(state, sourceTask);
  assertActiveHandoff(state, sourceTask, handoff);
  assertHandoffDependencies(state, sourceTask, handoff);
  if (verifiedAttachmentIds !== undefined) {
    const gate = evaluate(state, candidate, sourceTask, verifiedAttachmentIds);
    if (gate.status !== 'ready' || gate.digest !== origin.sourceGateDigest) {
      blocked('上游验收的当前证据无法复核，请检查附件或重新验收。');
    }
  }
}

export function invalidateCodexContinuations(state) {
  const invalidated = [];
  for (const run of state.codexRuns.filter((item) => active.has(item.status) || resumable.has(item.status))) {
    try { assertCodexContinuation(state, run); }
    catch (error) {
      if (error.statusCode !== 409) throw error;
      blockContinuation(state, run, error.message);
      invalidated.push(run.id);
    }
  }
  return invalidated;
}

export function staleCodexRuns(state, taskIds) {
  const taskSet = new Set(taskIds);
  for (const run of state.codexRuns.filter((item) => taskSet.has(item.taskId) && item.status !== 'stale')) {
    if (run.status === 'succeeded') continue;
    revokeGrant(state, run);
    run.uncertain ||= executing.has(run.status) && ['launching', 'running'].includes(run.phase);
    update(run, 'stale', '任务修订或范围已改变。原运行记录可查。');
  }
}

function validateCheckResult(value, fail) {
  const keys = ['checkId', 'commit', 'status', 'tests', 'reason'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key)) ||
      value.checkId !== managedTests || typeof value.commit !== 'string' || !commit.test(value.commit) ||
      !['passed', 'failed', 'skipped', 'not_run'].includes(value.status) || typeof value.reason !== 'string' ||
      value.reason.length > 500 || (value.status !== 'passed' && !value.reason.trim())) fail(400, '受管检查结果无效。');
  const tests = value.tests;
  const counts = ['total', 'passed', 'failed', 'skipped', 'cancelled', 'todo'];
  const textFields = ['command', 'summary'];
  if (tests !== undefined && (!tests || typeof tests !== 'object' || Array.isArray(tests) ||
      Object.keys(tests).some((key) => ![...counts, ...textFields, 'exitCode'].includes(key)) ||
      counts.some((key) => !Number.isSafeInteger(tests[key]) || tests[key] < 0 || tests[key] > 1_000_000) ||
      (tests.exitCode !== null && (!Number.isSafeInteger(tests.exitCode) || Math.abs(tests.exitCode) > 0xffffffff)) ||
      textFields.some((key) => typeof tests[key] !== 'string' || !tests[key].trim() || tests[key].length > (key === 'command' ? 1600 : 1000)))) fail(400, '受管检查计数无效。');
  if (value.status === 'passed' && (!tests || tests.total < 1 || tests.passed !== tests.total || tests.exitCode !== 0 ||
      ['failed', 'skipped', 'cancelled', 'todo'].some((key) => tests[key] !== 0))) fail(400, '通过的受管检查须有全通过的实际测试。');
}

function matchesCompletedCheck(check, result) {
  return check?.status === 'passed' && check.commit === result?.commit && isDeepStrictEqual(check.tests, result?.tests);
}

export function validateStoredCodexChecks(run, delivery, candidate, knownIds) {
  const exit = run.verification?.exit;
  if (!validProcessExit(exit) || (exit?.method === 'supervisor_stop' &&
      (run.status !== 'succeeded' || delivery?.source !== 'agent' || !delivery.sourceIdentity || run.verification.deliveryId !== delivery.id))) {
    throw new Error('备份中的 Codex 进程结束回执不一致。');
  }
  if (run.checkResults === undefined) return;
  const malformed = () => { throw new Error('备份中 Codex 检查的来源、运行尝试或实际证明不匹配。'); };
  if (!Array.isArray(run.checkResults) || !Number.isSafeInteger(run.attempt) || run.attempt < 0) malformed();
  const attempts = new Set();
  for (const check of run.checkResults) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) malformed();
    const { id, createdAt, runId, attempt, source, environment, ...payload } = check;
    if (typeof id !== 'string' || !id.trim() || knownIds.has(id) || typeof createdAt !== 'string' ||
        !Number.isFinite(Date.parse(createdAt)) || runId !== run.id || !Number.isSafeInteger(attempt) ||
        attempt < 1 || attempt > run.attempt || attempts.has(attempt) || source !== checkSource || environment !== checkEnvironment) malformed();
    validateCheckResult(payload, malformed);
    knownIds.add(id);
    attempts.add(attempt);
    if (run.status === 'succeeded' && attempt === run.attempt) {
      const verification = run.verification;
      if (!matchesCompletedCheck(check, verification) || verification.source !== checkSource ||
          verification.runId !== run.id || verification.deliveryId !== delivery?.id ||
          delivery?.artifact?.kind !== 'git_commit' || delivery.artifact.commit !== check.commit ||
          candidate?.taskId !== run.taskId || candidate.projectId !== run.projectId || candidate.revision !== run.revision) malformed();
    }
  }
  if (run.status === 'succeeded' && attempts.size && !attempts.has(run.attempt)) malformed();
}

function validProcessExit(exit) {
  if (exit == null) return true;
  if (typeof exit !== 'object' || Array.isArray(exit) ||
    Object.keys(exit).some(key => !['method', 'code', 'naturalExit', 'turnCompleted', 'processGroupStopped'].includes(key))) return false;
  if (exit.method === 'supervisor_stop') return exit.code === null && exit.naturalExit === false &&
    typeof exit.turnCompleted === 'boolean' && exit.processGroupStopped === true;
  return (exit.method === undefined || exit.method === 'natural') && exit.naturalExit === true &&
    exit.turnCompleted === true && exit.code === 0 && (exit.processGroupStopped === undefined || exit.processGroupStopped === true);
}

function saveCheckResult(run, value, record, fail) {
  validateCheckResult(value, fail);
  const tests = value.tests;
  const snapshot = { checkId: value.checkId, commit: value.commit, status: value.status, reason: value.reason,
    ...(tests && { tests }), runId: run.id, attempt: run.attempt, source: checkSource, environment: checkEnvironment };
  run.checkResults ??= [];
  const prior = run.checkResults.find((item) => item.attempt === run.attempt && item.checkId === value.checkId);
  if (prior) {
    const { id, createdAt, ...stored } = prior;
    if (!isDeepStrictEqual(snapshot, stored)) fail(409, '这次尝试的受管检查记录已固定。');
    return;
  }
  run.checkResults.push(record(snapshot));
}

export function manageCodexRun(state, action, data, actor, helpers, options) {
  const { fail, findRow, record, assertCurrent, assertDependencies, assertHandoffDependencies, assertWorkBoundary, createHandoff, createGrant, createCandidate, latestTaskHandoff,
    evaluate, refreshCandidateGate } = helpers;
  const worker = actor.name === 'codex_worker';
  const internal = ['codex.claim', 'codex.step', 'codex.finish', 'codex.fail', 'codex.reject'].includes(action);
  if (!action.startsWith('codex.')) return undefined;
  if (worker !== internal || (!worker && actor.name !== 'owner')) fail(404, '操作不可用。');

  const validate = (run, verifiedAttachmentIds) => {
    if (!run.continuation) assertCodexContinuation(state, run);
    const task = findRow(state.tasks, run.taskId);
    const handoff = findRow(state.handoffs, run.handoffId);
    assertCurrent(task, run.revision);
    assertActiveHandoff(state, task, handoff);
    assertDependencies(state, task);
    if (handoff.taskId !== task.id || handoff.projectId !== task.projectId || handoff.revision !== run.revision) fail(409, '交接与运行任务不匹配。');
    assertHandoffDependencies(state, task, handoff);
    assertWorkBoundary(state, task, handoff);
    if (run.continuation) assertCodexContinuation(state, run, evaluate, verifiedAttachmentIds);
    return { task, handoff };
  };
  const canConfigure = () => {
    if (!options.codexEnabled) fail(409, '本机 Codex 执行器未启用。');
  };

  if (action === 'codex.start') {
    canConfigure();
    const task = findRow(state.tasks, data.taskId);
    assertCurrent(task, data.expectedRevision);
    assertDependencies(state, task);
    const prior = state.codexRuns.findLast((item) => item.taskId === task.id && item.revision === task.revision &&
      (item.handoffEpoch ?? 0) === (task.handoffEpoch ?? 0));
    const replacing = prior?.status === 'stale' && isAutomatic(state, prior);
    if (replacing) {
      if (options.continuation !== undefined || !canReplaceCodexRun(state, prior) || !planningContext(state, task)) {
        fail(409, '历史接续无法直接续用。请核对原运行、当前项目计划和前置验收后重新授权。');
      }
    } else if (prior) return prior;
    if (['accepted', 'needs_changes'].includes(task.status)) fail(409, '请先确认新的任务修订。');
    if (state.deliveries.some((item) => item.taskId === task.id && item.revision === task.revision)) {
      fail(409, '当前修订已有交付，请先检查交付记录。');
    }
    let followThrough;
    if (data.nextTaskId) {
      const plan = state.projects.find((item) => item.id === task.projectId)?.planning?.active;
      const successor = findRow(state.tasks, data.nextTaskId);
      assertActiveTask(state, successor);
      const planned = plan?.milestones.flatMap((item) => item.tasks).find((item) => item.taskId === successor.id);
      if (successor.projectId !== task.projectId || !planned?.dependsOn.includes(task.id) || successor.scopeHold ||
          !['confirmed', 'handed_off'].includes(successor.status)) {
        fail(409, '只可授权已批准计划中直接依赖本任务、且已确认的下一项。');
      }
      followThrough = { taskId: successor.id, revision: successor.revision, planRevision: plan.revision, status: 'awaiting_acceptance' };
    }
    const handoff = replacing ? createHandoff(state, task) : data.handoffId == null
      ? state.handoffs.findLast((item) => item.taskId === task.id && item.revision === task.revision && currentHandoffEpoch(task, item)) ?? createHandoff(state, task)
      : findRow(state.handoffs, data.handoffId);
    if (handoff.taskId !== task.id || handoff.revision !== task.revision) fail(409, '请使用当前任务的交接。');
    if (latestTaskHandoff(state, task)?.id !== handoff.id) fail(409, '请使用当前任务的交接。');
    assertActiveHandoff(state, task, handoff);
    assertHandoffDependencies(state, task, handoff);
    assertWorkBoundary(state, task, handoff);
    const run = record({ projectId: task.projectId, taskId: task.id, revision: task.revision, handoffId: handoff.id,
      ...(task.handoffEpoch ? { handoffEpoch: task.handoffEpoch } : {}),
      status: 'queued', phase: null, attempt: 0, uncertain: false, updatedAt: stamp(), ...(followThrough ? { followThrough } : {}),
      ...(options.continuation ? { continuation: options.continuation } : {}) });
    run.reportId = `devhub-${run.id}`;
    state.codexRuns.push(run);
    return run;
  }

  const run = findRow(state.codexRuns, data.id);
  if (action === 'codex.cancel') {
    if (!active.has(run.status)) fail(409, '该运行已结束。');
    revokeGrant(state, run);
    return update(run, run.status === 'queued' ? 'cancelled' : 'cancelling', '已请求停止并撤销回传权限。');
  }
  if (action === 'codex.resume') {
    canConfigure();
    validate(run);
    if (!resumable.has(run.status) || !options.stoppedVerified || run.attempt !== options.verifiedAttempt || run.status !== options.verifiedStatus) {
      fail(409, '恢复前需要确认旧执行已停止，且运行记录未变化。');
    }
    run.uncertain = false;
    return update(run, 'queued');
  }
  if (action === 'codex.releaseStopped') {
    if (run.status !== 'stale' || !run.uncertain || !options.stoppedVerified ||
        run.attempt !== options.verifiedAttempt || run.status !== options.verifiedStatus) fail(409, '旧运行仍需核对。');
    run.uncertain = false;
    return update(run, 'stale', '旧运行已停止，原任务修订已失效。');
  }
  if (action === 'codex.reject') {
    if (run.status !== 'queued') fail(409, '这次运行已变化。');
    if (!run.continuation && legacyPredecessor(state, run)) return blockContinuation(state, run, legacyOriginReason);
    return update(run, 'failed', typeof data.reason === 'string' ? data.reason.slice(0, 500) : '任务修订或前置验收已变化，请重新核对。');
  }
  if (action === 'codex.claim') {
    canConfigure();
    if (run.continuation && !(options.verifiedAttachmentIds instanceof Set)) fail(409, '缺少上游候选的独立附件复核。');
    const { handoff, task } = validate(run, options.verifiedAttachmentIds);
    if (run.status !== 'queued' || state.codexRuns.some((item) => executing.has(item.status) || item.uncertain)) fail(409, '执行器正忙，或上次运行仍需核对。');
    run.attempt++;
    run.phase = 'preflight';
    run.pid = null;
    delete run.jobName;
    run.processStartedAt = null;
    run.startedAt = stamp();
    run.finishedAt = null;
    update(run, 'running');
    const grant = createGrant(state, handoff, { codexRunId: run.id, reportId: run.reportId });
    run.grantId = grant.id;
    return { run, handoff, task, grant };
  }
  if (run.attempt !== data.attempt || (!executing.has(run.status) && !(action === 'codex.fail' && run.status === 'stale'))) {
    fail(409, '这次运行已失效。');
  }

  if (action === 'codex.fail') {
    revokeGrant(state, run);
    run.finishedAt = stamp();
    run.uncertain = data.uncertain === true;
    const status = run.status === 'stale' ? 'stale' :
      run.uncertain ? 'interrupted' : run.status === 'cancelling' ? 'cancelled' : 'failed';
    return update(run, status, typeof data.reason === 'string' ? data.reason.slice(0, 500) : '运行未完成。');
  }
  if (run.status !== 'running') fail(409, '这次运行正在停止。');
  const { task } = validate(run);
  if (action === 'codex.step') {
    if (data.plan) {
      if (run.plan && !isDeepStrictEqual(run.plan, data.plan)) fail(409, '运行范围已冻结。');
      run.plan = data.plan;
    }
    if (data.phase) {
      if (!phases.includes(data.phase)) fail(400, '未知执行阶段。');
      run.phase = data.phase;
    }
    if (data.jobName !== undefined) {
      if (data.phase !== 'launching' || !validCodexJobName(data.jobName) || !['repair', 'report'].includes(data.codexStage)) fail(400, '受管进程组标识或阶段无效。');
      const grant = findRow(state.grants, run.grantId);
      grant.codexStage = data.codexStage;
      grant.codexAttempt = run.attempt;
      run.jobName = data.jobName;
      run.pid = null;
      run.processStartedAt = null;
    }
    if (Number.isSafeInteger(data.pid) && data.pid > 0) run.pid = data.pid;
    if (typeof data.processStartedAt === 'string') run.processStartedAt = data.processStartedAt;
    if (data.checkResult !== undefined) saveCheckResult(run, data.checkResult, record, fail);
    return update(run, 'running');
  }
  if (action === 'codex.finish') {
    const result = data.verification;
    const delivery = state.deliveries.find((item) => item.handoffId === run.handoffId && item.reportId === run.reportId);
    if (!delivery || delivery.id !== result?.deliveryId || delivery.artifact?.kind !== 'git_commit' ||
        delivery.artifact.commit !== result.commit || !Number.isSafeInteger(result.tests?.passed) ||
        result.tests.passed < 1 || result.tests.passed !== result.tests.total || result.tests.exitCode !== 0 ||
        !Array.isArray(result.changedFiles) || !result.changedFiles.length || !validProcessExit(result.exit)) {
      fail(409, '真实交付、提交或独立测试结果不匹配。');
    }
    const check = run.checkResults?.find((item) => item.attempt === run.attempt);
    if (run.checkResults?.length && !matchesCompletedCheck(check, result)) fail(409, '受管复跑证明和当前交付的测量不匹配。');
    const activate = !task.currentCandidateId && latestTaskHandoff(state, task)?.id === delivery.handoffId;
    const candidate = createCandidate(state, delivery, task, { activate });
    const verification = record({ source: checkSource, runId: run.id, deliveryId: delivery.id,
      commit: result.commit, changedFiles: result.changedFiles, tests: result.tests, exit: result.exit ?? null, reconciled: result.reconciled === true });
    run.verification = verification;
    run.deliveryId = delivery.id;
    run.candidateId = candidate.id;
    run.finishedAt = stamp();
    run.uncertain = false;
    revokeGrant(state, run);
    update(run, 'succeeded');
    refreshCandidateGate(state, candidate, task);
    return run;
  }
  fail(404, '操作不可用。');
}

export function queueApprovedSuccessor(state, candidate, decision, start) {
  const current = state.codexRuns.find((item) => item.candidateId === candidate.id && item.status === 'succeeded');
  const next = current?.followThrough;
  if (!next || next.status !== 'awaiting_acceptance') return;
  const activePlan = state.projects.find((item) => item.id === current.projectId)?.planning?.active;
  if (activePlan?.revision !== next.planRevision) {
    Object.assign(next, { status: 'blocked', reason: '项目计划已更新，请重新授权下一项。' });
    return;
  }
  try {
    const continuation = { sourceRunId: current.id, sourceTaskId: current.taskId, sourceTaskRevision: current.revision,
      sourceCandidateId: candidate.id, sourceDecisionId: decision.id, sourceGateDigest: decision.gateDigest, planRevision: next.planRevision };
    const run = start({ taskId: next.taskId, expectedRevision: next.revision }, continuation);
    if (run.status !== 'queued' || !isDeepStrictEqual(run.continuation, continuation)) {
      Object.assign(next, { status: 'blocked', reason: '下一项已有单独的运行，请查看原记录，无需重复派发。' });
      return;
    }
    Object.assign(next, { status: 'queued', runId: run.id });
  } catch (error) {
    if (![400, 404, 409, 413].includes(error.statusCode)) throw error;
    Object.assign(next, { status: 'blocked', reason: error.message });
  }
}
