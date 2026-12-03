import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const intakeCollections = ['intakeRequests', 'intakeDispatches', 'intakeReceipts'];
export const intakeReviewSource = 'intake_independent_reviewer';
export const intakeReviewEnvironment = 'isolated-project-review';

const roles = ['controller', 'executor', 'reviewer'];
const unconsumed = new Set(['prepared', 'sending', 'sent', 'unknown', 'received']);
const openWriter = new Set(['sending', 'sent', 'unknown', 'received']);
const recoveryStatuses = new Set(['active', 'waiting', 'uncertain', 'not_sent', 'receipt_matched', 'exit_confirmed', 'attempt_reopened']);
const inFlight = new Set(['working', 'reviewing', 'retrying']);
const stamp = () => new Date().toISOString();
const record = (fields) => ({ id: randomUUID(), ...fields, createdAt: stamp() });
const problem = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }); };
const currentAttempt = (request) => request.attempts.at(-1);
const cleanText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;

function configuration(state, config) {
  if (!config?.projectId || !cleanText(config.controllerId, 120) || !config.targets ||
      typeof config.matchRequest !== 'function' || !cleanText(config.goal, 140) ||
      !Array.isArray(config.criteria) || !config.criteria.length || config.criteria.length > 12 ||
      config.criteria.some((item) => !cleanText(item, 160) || item !== item.trim()) ||
      new Set(config.criteria).size !== config.criteria.length ||
      (config.reviewEnvironment !== undefined && (!cleanText(config.reviewEnvironment, 100) || config.reviewEnvironment !== config.reviewEnvironment.trim())) ||
      roles.some((role) => !cleanText(config.targets[role], 160)) ||
      new Set(roles.map((role) => config.targets[role])).size !== roles.length) return null;
  return state.projects.find((project) => project.id === config.projectId && project.type === '合成试验' && project.activity !== 'archived') ?? null;
}

export function persistedIntakeTargets(state, config) {
  if (!configuration(state, config)) return null;
  const entry = state.intakeDispatches.findLast((dispatch) => dispatch.role === 'executor' &&
    dispatch.status === 'interrupted' && dispatch.binding.projectId === config.projectId &&
    dispatch.controllerId === config.controllerId && dispatch.interruption?.replacementTargets &&
    state.intakeRequests.some((request) => request.id === dispatch.requestId && !request.restored));
  const targets = entry?.interruption.replacementTargets;
  return targets && targets.controller === config.targets.controller &&
    configuration(state, { ...config, targets }) ? { ...targets } : null;
}

function taskFor(state, request) {
  return state.tasks.find((task) => task.id === request.taskId && task.projectId === request.projectId);
}

function scopeFor(config) {
  const scope = typeof config.scope === 'string' ? [config.scope] : config.scope ?? ['当前隔离项目中的候选改动'];
  if (!Array.isArray(scope) || !scope.length || scope.length > 12 || scope.some((value) => !cleanText(value, 160))) {
    problem(400, '试验项目的允许范围无效。');
  }
  return [...scope];
}

function taskIsCurrent(state, request, binding) {
  const task = taskFor(state, request);
  return Boolean(task && !task.scopeHold && !request.restored && task.revision === binding.revision &&
    request.requirementVersion === binding.requirementVersion && currentAttempt(request)?.id === binding.attemptId &&
    (task.handoffEpoch ?? 0) === (currentAttempt(request).handoffEpoch ?? 0) &&
    !['archived', 'paused'].includes(task.activity) && !['inbox', 'accepted', 'needs_changes'].includes(task.status));
}

function queue(state, config, request, attempt, role, phase, payload) {
  const dispatch = record({
    requestId: request.id,
    role,
    phase,
    status: 'prepared',
    controllerId: config.controllerId,
    target: config.targets[role],
    binding: { ...attempt.binding },
    payload: { ...payload },
    sendCount: 0,
    sendAuthorizedAt: null,
  });
  state.intakeDispatches.push(dispatch);
  return dispatch;
}

function enroll(state, config, request, task, helpers, priorFailure = null) {
  const handoff = helpers.createHandoff(state, task);
  const attemptId = randomUUID();
  const binding = {
    projectId: request.projectId, taskId: task.id, requirementVersion: request.requirementVersion, revision: task.revision,
    attemptId, handoffId: handoff.id, inputDigest: handoff.inputDigest,
  };
  const payload = { goal: request.goal, scope: [...request.scope], criteria: [...task.criteria], baselineRef: handoff.baselineRef };
  const attempt = { id: attemptId, binding, handoffEpoch: handoff.handoffEpoch ?? 0, payload, review: null, priorFailure };
  request.attempts.push(attempt);
  request.state = priorFailure ? 'retrying' : 'working';
  request.reason = priorFailure ? '独立复查发现问题，已排入唯一一次自动返工。' : '已保存任务，等待登记的项目主控派工。';
  queue(state, config, request, attempt, 'controller', 'assign', { ...payload, priorFailure });
}

function isUnconfirmedWriter(dispatch) {
  return dispatch?.role === 'executor' && openWriter.has(dispatch.status) && dispatch.exitVerified !== true;
}

export function hasUnconfirmedIntakeWriter(state, matches) {
  const liveRequests = new Set((state.intakeRequests ?? []).filter((request) => !request.restored).map((request) => request.id));
  return (state.intakeDispatches ?? []).some((dispatch) => isUnconfirmedWriter(dispatch) && liveRequests.has(dispatch.requestId) && matches(dispatch));
}

function stillWriting(state, projectId) {
  return hasUnconfirmedIntakeWriter(state, (dispatch) => dispatch.binding.projectId === projectId);
}

function anotherActive(state, request, projectId) {
  return state.intakeRequests.some((other) => {
    if (other.id === request.id || other.projectId !== projectId || other.restored || !inFlight.has(other.state)) return false;
    const attempt = currentAttempt(other);
    return attempt && taskIsCurrent(state, other, attempt.binding);
  });
}

function capture(state, config, request, raw, projectId, helpers, carriedGoal = false) {
  request.raw = raw;
  request.projectId = projectId;
  request.controllerId = config.controllerId;
  request.scope = [];
  request.criteria = [];
  request.goal = '';
  request.state = 'draft';
  request.reason = '';
  request.retryCount = 0;
  request.candidateId = null;
  if (projectId !== config.projectId) {
    request.reason = '先确认要处理哪个测试项目。';
    return request;
  }

  const recognized = config.matchRequest(raw, { carriedGoal });
  if (recognized) {
    request.goal = config.goal;
    request.scope = scopeFor(config);
    request.criteria = [...config.criteria];
  }
  const description = recognized ? `目标：${request.goal}\n原话：${raw}\n范围：${request.scope.join('、')}` : `原话：${raw}`;
  let task = taskFor(state, request);
  const alreadyAssigned = task && task.status !== 'inbox';
  if (!task) {
    task = helpers.createTask({ projectId, title: recognized ? request.goal : '交付需求草稿',
      description, criteria: [], baselineRef: config.baselineRef });
    request.taskId = task.id;
  }
  if (alreadyAssigned) {
    // Freeze the old task revision even if the new request needs clarification.
    helpers.confirmTask(state, task, { expectedRevision: task.revision, description });
    task.status = 'inbox';
    task.criteria = [];
    task.criterionRules = [];
  }

  task.title = recognized ? request.goal : '交付需求草稿';
  task.description = description;

  if (!recognized) {
    request.reason = '原话已保留。确认处理范围和可检查的结果后再派工。';
    return request;
  }
  if (stillWriting(state, projectId) || anotherActive(state, request, projectId)) {
    request.reason = '已有任务占用写入范围。等待原执行者确认退出后再提交。';
    return request;
  }

  const criteria = [...request.criteria];
  helpers.confirmTask(state, task, { expectedRevision: task.revision, title: request.goal, description, criteria,
    criterionRules: criteria.map((criterion) => ({
      criterion, source: intakeReviewSource, environment: config.reviewEnvironment ?? intakeReviewEnvironment, requiresAttachment: true,
    })) });
  enroll(state, config, request, task, helpers);
  return request;
}

export function handleIntakeOwner(state, action, data, config, helpers) {
  if (!configuration(state, config)) problem(404, '交付入口未在此实例启用。');
  if (!cleanText(data.raw, 1000)) problem(400, '请填写 1 至 1000 个字的原话。');
  if (action === 'intake.submit') {
    if (Object.keys(data).some((key) => !['raw', 'projectId'].includes(key))) problem(400, '交付请求包含未知字段。');
    const projectId = data.projectId || null;
    if (projectId !== null && projectId !== config.projectId) problem(404, '项目未获试验授权。');
    const request = record({ raw: data.raw, projectId, requirementVersion: 1, requirementHistory: [], attempts: [] });
    state.intakeRequests.push(request);
    return capture(state, config, request, data.raw, projectId, helpers);
  }
  if (action === 'intake.revise') {
    if (Object.keys(data).some((key) => !['id', 'raw', 'projectId'].includes(key))) problem(400, '补充请求包含未知字段。');
    const request = state.intakeRequests.find((item) => item.id === data.id && item.controllerId === config.controllerId &&
      (item.projectId == null || item.projectId === config.projectId) && !item.restored);
    if (!request) problem(404, '这条记录不存在或不可访问。');
    if (taskFor(state, request)?.status === 'accepted') problem(409, '已接受的交付请从新任务继续。');
    if (data.projectId && data.projectId !== config.projectId) problem(404, '项目未获试验授权。');
    const projectId = request.projectId ?? data.projectId ?? null;
    request.requirementHistory.push({ version: request.requirementVersion, raw: request.raw, goal: request.goal,
      scope: request.scope, criteria: request.criteria, at: stamp() });
    request.requirementVersion++;
    return capture(state, config, request, data.raw, projectId, helpers, Boolean(request.goal));
  }
  problem(404, '操作不可用。');
}

function permittedDispatch(state, config, dispatch) {
  return Boolean(dispatch && configuration(state, config) && dispatch.binding.projectId === config.projectId &&
    dispatch.controllerId === config.controllerId && dispatch.target === config.targets[dispatch.role] &&
    state.intakeRequests.some((request) => request.id === dispatch.requestId && !request.restored));
}

export function nextIntakeDispatch(state, config) {
  return state.intakeDispatches.find((entry) => {
    if (!permittedDispatch(state, config, entry) || entry.status !== 'prepared' ||
        (entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > Date.now())) return false;
    const request = state.intakeRequests.find((item) => item.id === entry.requestId);
    return inFlight.has(request.state) && taskIsCurrent(state, request, entry.binding);
  }) ?? null;
}

export function claimIntakeDispatch(state, config) {
  const dispatch = nextIntakeDispatch(state, config);
  if (!dispatch) return null;
  dispatch.status = 'sending';
  dispatch.sentIntentAt = stamp();
  dispatch.sendAuthorizedAt = null;
  dispatch.sendCount++;
  delete dispatch.nextAttemptAt;
  return structuredClone(dispatch);
}

export function authorizeIntakeDispatch(state, config, id) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === id);
  if (!permittedDispatch(state, config, dispatch) || dispatch.status !== 'sending' || dispatch.sendAuthorizedAt !== null) return null;
  const request = state.intakeRequests.find((entry) => entry.id === dispatch.requestId);
  if (!inFlight.has(request.state) || !taskIsCurrent(state, request, dispatch.binding)) return null;
  dispatch.sendAuthorizedAt = stamp();
  return structuredClone(dispatch);
}

export function isUnsentIntakeDispatch(dispatch) {
  // An older sending row without the field could have called the transport.
  return dispatch.status === 'sending' && dispatch.sendAuthorizedAt === null && dispatch.externalRef === undefined;
}

export function recoverUnsentIntakeDispatch(state, config, id) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === id);
  if (!permittedDispatch(state, config, dispatch) || !isUnsentIntakeDispatch(dispatch)) return;
  recordIntakeDispatch(state, config, id, { status: 'not_sent' }, { lookup: true });
  recordIntakeRecovery(state, config, id, 'not_sent');
}

export function awaitingIntakeDispatches(state, config) {
  return state.intakeDispatches.filter((entry) => permittedDispatch(state, config, entry) && (
    ['sending', 'sent', 'unknown'].includes(entry.status) ||
    entry.role === 'executor' && entry.status === 'received' && entry.exitVerified !== true &&
      !state.intakeReceipts.some((row) => row.dispatchId === entry.id && row.status === 'pending')
  ));
}

export function recoveringIntakeWriters(state, config) {
  return state.intakeDispatches.filter((dispatch) => dispatch.role === 'executor' &&
    openWriter.has(dispatch.status) && dispatch.exitVerified !== true && permittedDispatch(state, config, dispatch))
    .map((dispatch) => dispatch.id);
}

export function recordIntakeRecovery(state, config, dispatchId, status) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === dispatchId);
  if (!permittedDispatch(state, config, dispatch) || dispatch.role !== 'executor' || !recoveryStatuses.has(status)) return;
  dispatch.recovery ??= [];
  if (dispatch.recovery.some((event) => event.status === status)) return;
  dispatch.recovery.push({ status, at: stamp(), turnId: dispatch.externalRef ?? null });
}

function validInterruptionProof(proof, dispatch) {
  return proof?.historyStatus === 'interrupted' && proof.processTreeExited === true &&
    proof.threadId === dispatch.target && typeof proof.archivedSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(proof.archivedSha256) && cleanText(proof.checkedAt, 40) &&
    Number.isFinite(Date.parse(proof.checkedAt));
}

export function uncertainIntakeWriter(state, config, id) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === id);
  if (!permittedDispatch(state, config, dispatch) || dispatch.role !== 'executor' ||
      dispatch.status !== 'unknown' || dispatch.exitVerified === true) return null;
  const request = state.intakeRequests.find((item) => item.id === dispatch.requestId);
  return inFlight.has(request.state) && taskIsCurrent(state, request, dispatch.binding) ? dispatch : null;
}

export function intakeRecoveryAlreadyUsed(state, dispatch) {
  return state.intakeDispatches.some((entry) => entry.requestId === dispatch.requestId && entry.interruption);
}

export function recordIntakeRecoveryBlocker(state, config, id, reason) {
  const dispatch = uncertainIntakeWriter(state, config, id);
  if (!dispatch || !cleanText(reason, 240)) return;
  dispatch.recoveryBlocker = reason;
}

// Only the local recovery supervisor calls this, after checking the OS, original
// Codex history and archived bytes. It is deliberately not an intake owner action.
export function recoverInterruptedIntake(state, config, data, helpers) {
  if (!configuration(state, config)) problem(404, '交付入口未在此实例启用。');
  const dispatch = state.intakeDispatches.find((entry) => entry.id === data.dispatchId);
  if (!permittedDispatch(state, config, dispatch) || dispatch.role !== 'executor' || dispatch.phase !== 'execute' ||
      dispatch.binding.taskId !== data.taskId || !cleanText(data.turnId, 200) || dispatch.externalRef !== data.turnId) {
    problem(409, '原执行任务、派工或回合不匹配。');
  }
  if (!validInterruptionProof(data.proof, dispatch)) problem(400, '需要原回合中断记录、进程树退出确认和半成品摘要。');
  if (data.automatic === true && intakeRecoveryAlreadyUsed(state, dispatch)) {
    problem(409, '任务已自动新开过一次尝试。请人工核对本次中断。');
  }
  const replacementConfig = { ...config, targets: data.newTargets };
  if (!configuration(state, replacementConfig) || replacementConfig.targets.controller !== config.targets.controller ||
      ['executor', 'reviewer'].some((role) => roles.some((oldRole) => config.targets[oldRole] === data.newTargets[role]))) {
    problem(400, '需要为恢复尝试登记新的执行和复查会话，原项目主控保持不变。');
  }

  const request = state.intakeRequests.find((entry) => entry.id === dispatch.requestId);
  const attempt = currentAttempt(request);
  const task = taskFor(state, request);
  const handoff = state.handoffs.find((entry) => entry.id === dispatch.binding.handoffId);
  if (!['working', 'retrying'].includes(request.state) || dispatch.status !== 'unknown' || dispatch.exitVerified === true ||
      !dispatch.recovery?.some((event) => event.status === 'uncertain' && event.turnId === data.turnId) ||
      !taskIsCurrent(state, request, dispatch.binding) || !isDeepStrictEqual(attempt.binding, dispatch.binding) ||
      handoff?.taskId !== task.id || handoff.projectId !== task.projectId || handoff.revision !== task.revision ||
      handoff.inputDigest !== dispatch.binding.inputDigest || (handoff.handoffEpoch ?? 0) !== (attempt.handoffEpoch ?? 0) ||
      attempt.candidate || task.currentCandidateId || request.candidateId ||
      state.intakeReceipts.some((entry) => entry.dispatchId === dispatch.id && entry.status === 'pending')) {
    problem(409, '原尝试不再处于可恢复的待核对状态。');
  }
  const otherWriting = hasUnconfirmedIntakeWriter(state, (entry) =>
    entry.id !== dispatch.id && entry.binding.projectId === task.projectId);
  if (otherWriting || anotherActive(state, request, task.projectId)) problem(409, '项目已有其他活动派工，暂不能恢复。');

  // Preserve the old attempt as interrupted. The archive is evidence of what
  // stopped, not an execution receipt or a candidate for the new revision.
  dispatch.status = 'interrupted';
  dispatch.transportStatus = 'interrupted';
  dispatch.exitVerified = true;
  attempt.exited = true;
  attempt.interrupted = true;
  recordIntakeRecovery(state, config, dispatch.id, 'exit_confirmed');
  helpers.confirmTask(state, task, { expectedRevision: task.revision });
  enroll(state, replacementConfig, request, task, helpers);
  const replacement = currentAttempt(request);
  dispatch.interruption = {
    threadId: data.proof.threadId,
    historyStatus: data.proof.historyStatus,
    processTreeExited: true,
    archivedSha256: data.proof.archivedSha256,
    checkedAt: data.proof.checkedAt,
    replacementAttemptId: replacement.id,
    replacementRevision: task.revision,
    replacementTargets: { ...replacementConfig.targets },
  };
  recordIntakeRecovery(state, config, dispatch.id, 'attempt_reopened');
  request.reason = '已确认原执行者退出，半成品已封存。原任务的新执行尝试已排队。';
  return { taskId: task.id, dispatchId: dispatch.id, attemptId: replacement.id, revision: task.revision,
    requirementVersion: request.requirementVersion };
}

export function recordIntakeDispatch(state, config, dispatchId, receipt, { lookup = false } = {}) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === dispatchId);
  if (!permittedDispatch(state, config, dispatch)) problem(404, '派工记录不存在或不可访问。');
  if (!['sending', 'sent', 'unknown'].includes(dispatch.status)) return dispatch;
  const { status, externalRef } = receipt ?? {};
  if (!['sent', 'not_sent', 'unknown', 'busy', 'rejected'].includes(status) ||
      (externalRef !== undefined && !cleanText(externalRef, 200))) problem(400, '派工回执无效。');
  // A busy lookup says nothing about whether the earlier send reached the target.
  if (lookup && status === 'busy') return dispatch;
  const retryable = ['not_sent', 'busy', 'rejected'].includes(status);
  dispatch.status = retryable ? 'prepared' : status;
  dispatch.transportStatus = status;
  if (retryable) dispatch.nextAttemptAt = new Date(Date.now() + 750).toISOString();
  if (externalRef !== undefined) dispatch.externalRef = externalRef;
  return dispatch;
}

export function saveIntakeReceipt(state, config, dispatchId, value) {
  const dispatch = state.intakeDispatches.find((entry) => entry.id === dispatchId);
  if (!permittedDispatch(state, config, dispatch)) problem(404, '派工记录不存在或不可访问。');
  if (!value || !cleanText(value.id, 160) || !isDeepStrictEqual(value.binding, dispatch.binding) ||
      !value.result || typeof value.result !== 'object' || Array.isArray(value.result) ||
      Buffer.byteLength(JSON.stringify(value.result), 'utf8') > 128 * 1024) {
    problem(400, '回执与派工记录不匹配。');
  }
  const prior = state.intakeReceipts.find((row) => row.dispatchId === dispatchId && row.externalId === value.id);
  if (prior) {
    if (!isDeepStrictEqual(prior.result, value.result)) problem(409, '同一回执编号已用于不同的结果。');
    return { ...prior, duplicate: true };
  }
  // Another transport-generated ID for a completed delivery can be retained for audit but cannot run again.
  const ignored = ['received', 'consumed'].includes(dispatch.status);
  if (!ignored && !['sending', 'sent', 'unknown'].includes(dispatch.status)) problem(409, '此派工没有等待回执。');
  const row = record({ dispatchId, externalId: value.id, binding: { ...value.binding },
    status: ignored ? 'ignored' : 'pending', result: structuredClone(value.result) });
  state.intakeReceipts.push(row);
  if (!ignored) dispatch.status = 'received';
  else if (dispatch.role === 'executor' && value.result.exited === true) {
    // A later, independently correlated exit receipt can release only the writer lease.
    dispatch.exitVerified = true;
    if (!state.intakeReceipts.some((entry) => entry.dispatchId === dispatch.id && entry.status === 'pending')) dispatch.status = 'consumed';
  }
  return row;
}

export function pendingIntakeReceipt(state, config) {
  return state.intakeReceipts.find((row) => row.status === 'pending' &&
    permittedDispatch(state, config, state.intakeDispatches.find((dispatch) => dispatch.id === row.dispatchId))) ?? null;
}

function pause(request, reason) {
  request.state = 'paused';
  request.reason = reason;
}

function executorArtifact(value) {
  return value?.kind === 'build_digest' && cleanText(value.label, 160) && /^[a-f0-9]{64}$/.test(value.sha256) ||
    value?.kind === 'git_commit' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit);
}

function evaluation(result, attempt) {
  const criteria = attempt.payload.criteria;
  if (result.independentlyReviewed !== true || result.candidateDigest !== attempt.candidate.digest || !Array.isArray(result.checks) ||
      result.checks.length > criteria.length) return null;
  const indexed = new Map();
  for (const item of result.checks) {
    if (!criteria.includes(item?.criterion) || indexed.has(item.criterion) || !['pass', 'fail', 'not_run'].includes(item.status) ||
        (item.evidence !== undefined && !cleanText(item.evidence, 16000))) return null;
    indexed.set(item.criterion, { criterion: item.criterion, status: item.status, ...(item.evidence && { evidence: item.evidence }) });
  }
  return criteria.map((criterion) => indexed.get(criterion) ?? { criterion, status: 'not_run' });
}

async function reviewCandidate(state, config, request, task, attempt, result, helpers) {
  if (task.currentCandidateId !== attempt.candidate?.id) {
    pause(request, '当前候选已变更，旧复查回执只能保留在历史中。');
    return;
  }
  const checks = evaluation(result, attempt);
  if (!checks) {
    pause(request, '独立复查的候选、身份或验收结果不匹配。');
    return;
  }
  const candidate = state.candidates.find((row) => row.id === attempt.candidate.id);
  const proofs = checks.filter((check) => check.status !== 'not_run' && check.evidence);
  const capacity = helpers.reviewAttachmentCapacity(state, proofs);
  if (capacity) {
    attempt.review = 'not_run';
    attempt.checks = checks;
    pause(request, '复查回执已保存，附件无法归档。' + capacity);
    return;
  }
  for (const [index, check] of proofs.entries()) {
    if (!helpers.saveAttachment) problem(503, '试验证据存储暂不可用。');
    const metadata = await helpers.saveAttachment({
      filename: `复查-${attempt.binding.revision}-${index + 1}.txt`,
      contentType: 'text/plain',
      base64: Buffer.from(check.evidence, 'utf8').toString('base64'),
    });
    helpers.addReviewEvidence(state, candidate, task, check, config.targets.reviewer, metadata);
  }

  const gate = helpers.evaluate(state, candidate, task);
  candidate.gate = gate;
  const missing = checks.some((check) => check.status === 'not_run' || !check.evidence) || gate.missing.length > 0;
  attempt.review = missing ? 'not_run' : gate.status === 'ready' ? 'pass' : 'fail';
  attempt.checks = checks;
  request.reason = '复查证据已归档，等待项目主控处理。';
  queue(state, config, request, attempt, 'controller', 'review_result', { candidate: attempt.candidate, review: attempt.review, checks });
}

function afterReview(state, config, request, task, attempt, helpers) {
  if (task.currentCandidateId !== attempt.candidate?.id) {
    pause(request, '候选已变更，旧复查结果保留在历史中。');
  } else if (attempt.review === 'pass') {
    request.state = 'awaiting_acceptance';
    request.reason = '独立复查通过。请在原任务页核对证据并决定是否接受。';
  } else if (attempt.review !== 'fail') {
    pause(request, '有必需项未测或缺少证据，待补齐后再核对。');
  } else if (request.retryCount >= 1 || attempt.exited !== true || stillWriting(state, request.projectId)) {
    pause(request, request.retryCount >= 1 ? '第二轮复查仍失败，已停止自动返工。' : '旧执行者尚未确认退出。');
  } else {
    const failure = { candidateId: attempt.candidate.id, candidateDigest: attempt.candidate.digest,
      checks: attempt.checks.filter((check) => check.status === 'fail') };
    request.retryCount++;
    request.candidateId = null;
    helpers.confirmTask(state, task, { expectedRevision: task.revision });
    enroll(state, config, request, task, helpers, failure);
  }
}

export async function consumeIntakeReceipt(state, config, receiptId, helpers) {
  const row = state.intakeReceipts.find((item) => item.id === receiptId);
  const dispatch = state.intakeDispatches.find((item) => item.id === row?.dispatchId);
  if (!row || !permittedDispatch(state, config, dispatch)) problem(404, '接收记录不存在或不可访问。');
  if (row.status !== 'pending') return row;
  const request = state.intakeRequests.find((item) => item.id === dispatch.requestId);
  const result = row.result;

  row.status = 'consumed';
  row.processedAt = stamp();
  dispatch.status = 'consumed';
  if (dispatch.role === 'executor') {
    dispatch.exitVerified = dispatch.exitVerified === true || result.exited === true;
    // Receipt processing and writer lease release are separate decisions.
    if (!dispatch.exitVerified) dispatch.status = 'received';
  }
  if (!taskIsCurrent(state, request, dispatch.binding) || !inFlight.has(request.state)) {
    row.status = 'stale';
    return row;
  }
  const task = taskFor(state, request);
  const attempt = currentAttempt(request);
  if (dispatch.role === 'controller' && dispatch.phase === 'assign') {
    if (result.acknowledged !== true) pause(request, '主控未确认该次派工。');
    else queue(state, config, request, attempt, 'executor', 'execute', { ...attempt.payload, priorFailure: attempt.priorFailure });
  } else if (dispatch.role === 'executor') {
    attempt.exited = dispatch.exitVerified;
    if (result.scopeOk !== true || !attempt.exited || !executorArtifact(result.artifact) || !cleanText(result.summary, 4000)) {
      pause(request, !attempt.exited ? '原执行者尚未确认退出，保留写入锁。' :
        cleanText(result.artifactError, 600) || '候选超出范围或缺少有效产物。');
    } else {
      const { handoffId, projectId, taskId, revision, inputDigest } = dispatch.binding;
      let delivery;
      try {
        delivery = helpers.submitDelivery(state, {
          schemaVersion: 1, handoffId, projectId, taskId, revision, inputDigest,
          reportId: dispatch.id, summary: result.summary, artifact: result.artifact,
        }, { name: 'intake_executor', id: dispatch.target, handoffId, reportId: dispatch.id });
      } catch (error) {
        if (error.statusCode !== 400) throw error;
        pause(request, '执行交付包含不支持的产物格式。');
        return row;
      }
      const candidate = helpers.createCandidate(state, delivery, task);
      attempt.candidate = { id: candidate.id, digest: candidate.digest, artifact: delivery.artifact };
      request.candidateId = candidate.id;
      request.state = 'reviewing';
      request.reason = '候选已锁定，等待独立复查员复跑。';
      queue(state, config, request, attempt, 'reviewer', 'review', { ...attempt.payload, candidate: attempt.candidate });
    }
  } else if (dispatch.role === 'reviewer') {
    await reviewCandidate(state, config, request, task, attempt, result, helpers);
  } else if (dispatch.phase === 'review_result') {
    if (result.acknowledged !== true) pause(request, '主控未确认已收取独立复查结果。');
    else afterReview(state, config, request, task, attempt, helpers);
  }
  return row;
}

export function intakeRequestForTask(state, taskId) {
  if (taskId) return state.intakeRequests?.findLast((request) => request.taskId === taskId);
}

export function intakeAcceptance(state, task, candidateId = task.currentCandidateId) {
  const request = intakeRequestForTask(state, task.id);
  if (!request) return null;
  const attempt = currentAttempt(request);
  return Boolean(request.state === 'awaiting_acceptance' && candidateId && task.currentCandidateId === candidateId &&
    request.candidateId === candidateId && attempt?.candidate?.id === candidateId && taskIsCurrent(state, request, attempt.binding));
}

export function validateIntakeBackup(state) {
  const bad = () => { throw new Error('备份中的交付试验编号或引用不匹配。'); };
  const requests = new Map(state.intakeRequests.map((request) => [request.id, request]));
  const dispatches = new Map(state.intakeDispatches.map((dispatch) => [dispatch.id, dispatch]));
  const attempts = new Map();
  for (const request of requests.values()) {
    const task = taskFor(state, request);
    if (!cleanText(request.raw, 1000) || !Array.isArray(request.attempts) || !Array.isArray(request.requirementHistory) ||
        !Number.isSafeInteger(request.requirementVersion) || request.requirementVersion < 1 ||
        request.projectId != null && !state.projects.some((project) => project.id === request.projectId && project.type === '合成试验') ||
        request.taskId !== undefined && !task) bad();
    for (const attempt of request.attempts) {
      if (!attempt?.binding || !cleanText(attempt.id, 160) || attempts.has(attempt.id)) bad();
      const handoff = state.handoffs.find((entry) => entry.id === attempt.binding.handoffId);
      if (!task || attempt.id !== attempt.binding.attemptId || attempt.binding.taskId !== task.id ||
          attempt.binding.projectId !== task.projectId || handoff?.taskId !== task.id ||
          handoff.revision !== attempt.binding.revision || handoff.inputDigest !== attempt.binding.inputDigest) bad();
      if (attempt.candidate && !state.candidates.some((candidate) => candidate.id === attempt.candidate.id &&
          candidate.taskId === task.id && candidate.revision === attempt.binding.revision && candidate.digest === attempt.candidate.digest)) bad();
      attempts.set(attempt.id, { requestId: request.id, binding: attempt.binding });
    }
  }
  for (const dispatch of dispatches.values()) {
    const attempt = attempts.get(dispatch.binding?.attemptId);
    if (!attempt || attempt.requestId !== dispatch.requestId || !roles.includes(dispatch.role) ||
        !isDeepStrictEqual(attempt.binding, dispatch.binding) ||
        dispatch.controllerId !== requests.get(dispatch.requestId)?.controllerId || !cleanText(dispatch.target, 160)) bad();
    if (dispatch.sendAuthorizedAt !== undefined && dispatch.sendAuthorizedAt !== null &&
        (!cleanText(dispatch.sendAuthorizedAt, 40) || !Number.isFinite(Date.parse(dispatch.sendAuthorizedAt)))) bad();
    if (dispatch.recovery !== undefined && (dispatch.role !== 'executor' || !Array.isArray(dispatch.recovery) ||
        dispatch.recovery.length > recoveryStatuses.size ||
        new Set(dispatch.recovery.map((event) => event?.status)).size !== dispatch.recovery.length ||
        dispatch.recovery.some((event) => !recoveryStatuses.has(event?.status) || !cleanText(event.at, 40) ||
          !Number.isFinite(Date.parse(event.at)) || (event.turnId !== null && !cleanText(event.turnId, 200))))) bad();
    if (dispatch.recoveryBlocker !== undefined &&
        (dispatch.role !== 'executor' || !cleanText(dispatch.recoveryBlocker, 240))) bad();
    if (dispatch.interruption !== undefined) {
      const replacement = attempts.get(dispatch.interruption?.replacementAttemptId);
      const targets = dispatch.interruption?.replacementTargets;
      if (dispatch.role !== 'executor' || dispatch.status !== 'interrupted' || dispatch.exitVerified !== true ||
          !validInterruptionProof(dispatch.interruption, dispatch) || replacement?.requestId !== dispatch.requestId ||
          replacement.binding.revision !== dispatch.binding.revision + 1 ||
          replacement.binding.revision !== dispatch.interruption.replacementRevision ||
          replacement.binding.requirementVersion !== dispatch.binding.requirementVersion ||
          targets !== undefined && (!targets || roles.some((role) => !cleanText(targets[role], 160)) ||
            new Set(roles.map((role) => targets[role])).size !== roles.length ||
            !state.intakeDispatches.some((entry) => entry.binding.attemptId === replacement.binding.attemptId &&
              entry.phase === 'assign' && entry.target === targets.controller))) bad();
    }
  }
  for (const receipt of state.intakeReceipts) {
    const dispatch = dispatches.get(receipt.dispatchId);
    if (!dispatch || !isDeepStrictEqual(dispatch.binding, receipt.binding) || !cleanText(receipt.externalId, 160)) bad();
  }
}

export function projectIntakeView(state, config) {
  const project = configuration(state, config);
  if (!project) return { enabled: false, items: [] };
  const items = state.intakeRequests.filter((row) => (row.projectId == null || row.projectId === config.projectId) &&
    row.controllerId === config.controllerId).map((row) => {
    const attempt = currentAttempt(row);
    const task = taskFor(state, row);
    const dispatch = state.intakeDispatches.findLast((entry) => entry.requestId === row.id && entry.binding.attemptId === attempt?.id &&
      unconsumed.has(entry.status));
    const current = attempt && taskIsCurrent(state, row, attempt.binding);
    const previousWriter = attempt && !current && state.intakeDispatches.findLast((entry) => entry.requestId === row.id &&
      entry.binding.attemptId === attempt.id && entry.role === 'executor');
    let status = row.state;
    let reason = row.reason;
    let recoveryBlocker = dispatch?.recoveryBlocker;
    const candidate = state.candidates.find((entry) => entry.id === row.candidateId && entry.id === task?.currentCandidateId);
    if (task?.status === 'accepted' && task.currentCandidateId === row.candidateId) {
      status = 'accepted';
      reason = '任务已经人工接受。';
    } else if (task?.status === 'needs_changes' && candidate?.status === 'returned') {
      status = 'returned';
      reason = '你已退回这份交付。可以补充要求，继续处理同一任务。';
    } else if (!row.restored && isUnconfirmedWriter(previousWriter)) {
      status = 'uncertain';
      recoveryBlocker = '原执行尝试已失效，仍在等原执行者的退出回执。收到后，可重新提交当前要求。';
      reason = recoveryBlocker;
    } else if (row.state === 'draft' && row.goal && previousWriter?.exitVerified &&
        !stillWriting(state, row.projectId) && !anotherActive(state, row, row.projectId)) {
      reason = '原执行者已退出。可重新提交当前要求。';
    } else if (row.state !== 'draft' && attempt && !current) {
      status = 'paused';
      reason = row.restored ? row.reason : '任务已经修订，旧回执保留但不会推进当前任务。';
    } else if (row.state === 'awaiting_acceptance' && candidate?.gate?.status !== 'ready') {
      status = 'paused';
      reason = '当前证据已不完整。请在原任务页查看验收详情。';
    } else if (inFlight.has(row.state) && dispatch?.status === 'unknown') {
      status = 'uncertain';
      reason = dispatch.recoveryBlocker
        ? dispatch.recoveryBlocker + ' 退出确认前保留写入锁，不会再次派工。'
        : dispatch.role === 'executor' && dispatch.recovery?.length
        ? '正在核对原执行回合。退出确认前保留写入锁，不会再次派工。'
        : '派工待核对。尚未确认送达，本机不会自动再派。';
    } else if (inFlight.has(row.state) && dispatch?.role === 'executor' && dispatch.recovery?.length) {
      reason = '正在恢复原执行回合。退出确认前保留写入锁，未完成的文件不会进入验收。';
    }
    return { id: row.id, projectId: row.projectId, taskId: row.taskId, raw: row.raw, goal: row.goal, scope: row.scope, criteria: row.criteria,
      state: status, reason, requirementVersion: row.requirementVersion, revision: task?.revision,
      retryCount: row.retryCount, candidateId: row.candidateId,
      ...(status === 'uncertain' && recoveryBlocker && { recoveryBlocker }),
      recoveries: state.intakeDispatches.filter((entry) => entry.requestId === row.id && entry.role === 'executor' && entry.recovery?.length)
        .flatMap((entry) => entry.recovery.map((event) => ({
          dispatchId: entry.id, attemptId: entry.binding.attemptId, revision: entry.binding.revision,
          status: event.status, at: event.at, turnId: event.turnId,
          ...(event.status === 'uncertain' && entry.recoveryBlocker && { reason: entry.recoveryBlocker }),
          ...(event.status === 'attempt_reopened' && entry.interruption ? {
            archivedSha256: entry.interruption.archivedSha256, replacementRevision: entry.interruption.replacementRevision,
          } : {}),
        }))),
      attempts: row.attempts.map((item) => ({
        id: item.id, revision: item.binding.revision, requirementVersion: item.binding.requirementVersion,
        candidateId: item.candidate?.id, review: item.review, ...(item.interrupted && { interrupted: true }),
        dispatches: state.intakeDispatches.filter((entry) => entry.requestId === row.id && entry.binding.attemptId === item.id)
          .map(({ id, role, phase, status, externalRef, createdAt }) => ({
            id, role, phase, status, turnId: externalRef ?? null, createdAt,
          })),
      })) };
  });
  return { enabled: true, projectId: project.id, projectName: project.name, items };
}
