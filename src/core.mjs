import { randomUUID, timingSafeEqual } from 'node:crypto';
import { digest } from './store.mjs';
import { handleLifecycle, summarizeEngagement } from './lifecycle.mjs';
import { handleDiscovery } from './discovery.mjs';
import { assertActiveProject, assertActiveTask, assertActiveHandoff, currentHandoffEpoch, hasUnsettledWork, renameProject, setActivity } from './project-management.mjs';
import { featureContext, handleFeature } from './features.mjs';
import { workBoundary, workBoundaryIssue, workBoundaryMessages } from './work-boundaries.mjs';
import { buildWorkflow } from './workflow.mjs';
import { assertCodexContinuation, manageCodexRun, queueApprovedSuccessor, staleCodexRuns } from './codex-jobs.mjs';
import { assertHandoffDependencies, assertTaskDependencies, handlePlanning, planningContext } from './planning.mjs';
import { handleOnboarding } from './onboarding.mjs';
import { failedReviewChecks, priorConstraints } from './handoff-context.mjs';
import {
  consumeIntakeReceipt, handleIntakeOwner, intakeAcceptance, intakeRequestForTask,
  intakeReviewEnvironment, intakeReviewSource, projectIntakeView, recoverInterruptedIntake as reopenInterruptedIntake,
} from './intake.mjs';
import { evaluateEvidence as evaluate, managedCheckEnvironment, managedCheckSource } from './project-checks.mjs';
import { checkFixture, fixtureCriteria, fixturePath, isReworkFixture, reworkMode, reviewReworkFixture } from './synthetic-rework.mjs';
import { closeInvalidDiagnosisRounds, recordDiagnosisRead, setDiagnosisRound, validateDiagnosisReport } from './diagnosis.mjs';

const now = () => new Date().toISOString();
const record = (fields) => ({ id: randomUUID(), ...fields, createdAt: now() });
const activeRuns = new Set(['awaiting_approval', 'queued', 'running']);
const sha256 = /^[a-f0-9]{64}$/i;
const gitCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const directionReportId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

export function fail(statusCode, message, publicCode) {
  throw Object.assign(new Error(message), { statusCode, publicCode });
}

export function fixedEqual(first, second) {
  return typeof first === 'string' && typeof second === 'string' &&
    Buffer.byteLength(first) === Buffer.byteLength(second) && timingSafeEqual(Buffer.from(first), Buffer.from(second));
}

function text(value, label, limit, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) fail(400, `${label}请填写有效内容。`);
  return value.trim();
}

export function findRow(rows, id) {
  const row = typeof id === 'string' && rows.find((entry) => entry.id === id);
  if (!row) fail(404, '这条记录不存在或不可访问。');
  return row;
}

function checkChoices(value, choices, label) {
  if (!choices.includes(value)) fail(400, `${label}无效。`);
  return value;
}

function criteria(values = []) {
  if (!Array.isArray(values) || values.length > 12) fail(400, '最多填写 12 条验收标准。');
  const list = values.map((item) => text(item, '验收标准', 160));
  if (new Set(list).size !== list.length) fail(400, '验收标准不能重复。');
  return list;
}

function observationTime(value, label = '观察时间') {
  if (value === undefined || value === '') return now();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) fail(400, `${label}必须包含时区。`);
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.valueOf() > Date.now() + 60_000) fail(400, `${label}无效或尚未发生。`);
  return date.toISOString();
}

function reference(data) {
  const ref = text(data, '代码基线', 160, true);
  if (ref && !gitCommit.test(ref)) fail(400, '代码基线必须是完整 Git commit SHA。');
  return ref.toLowerCase() || null;
}

function criterionRules(values, items, intake = false) {
  if (!Array.isArray(values) || values.length > items.length) fail(400, '验收规则必须对应当前验收条件。');
  const rules = values.map((value) => {
    if (!items.includes(value?.criterion)) fail(400, '验收规则不属于当前任务。');
    return { criterion: value.criterion, environment: text(value.environment, '环境', 100),
      source: checkChoices(value.source, ['owner_observation', 'local_check', managedCheckSource,
        ...(intake ? [intakeReviewSource] : [])], '证据来源'),
      requiresAttachment: value.requiresAttachment === true };
  });
  if (new Set(rules.map((rule) => rule.criterion)).size !== rules.length) fail(400, '同一验收条件只能有一条证据规则。');
  const managed = rules.filter((rule) => rule.source === managedCheckSource);
  if (managed.length > 1 || managed.some((rule) => rule.environment !== managedCheckEnvironment || rule.requiresAttachment)) {
    fail(400, '每项任务可使用一条 Windows 受管复跑规则。复跑结果由服务登记。');
  }
  return rules;
}

function assertCurrent(task, revision) {
  if (task.scopeHold) fail(409, '任务范围已经变更，先确认新的任务修订。');
  if (task.revision !== revision || task.status === 'inbox') fail(409, '任务修订已变化或尚未确认。');
}

function getCandidate(state, id, mustBeCurrent = true) {
  const candidate = findRow(state.candidates, id);
  const task = findRow(state.tasks, candidate.taskId);
  if (mustBeCurrent) {
    assertActiveTask(state, task);
    assertCurrent(task, candidate.revision);
    if (task.currentCandidateId !== candidate.id) fail(409, '请使用当前候选。');
  }
  return { candidate, task };
}

function assertWorkBoundary(state, task, handoff) {
  const boundary = workBoundary(state, task);
  const issue = workBoundaryIssue(boundary, handoff);
  if (issue) fail(409, workBoundaryMessages[issue], 'work_boundary_' + issue);
  if (boundary.scope && handoff) {
    assertLatestHandoff(state, task, handoff.id);
    assertTaskDependencies(state, task);
    assertHandoffDependencies(state, task, handoff);
  }
  return boundary.scope;
}

function createHandoff(state, task, selectedMemoryIds = []) {
  assertActiveTask(state, task);
  assertCurrent(task, task.revision);
  const boundary = assertWorkBoundary(state, task);
  if (boundary && ['accepted', 'needs_changes'].includes(task.status)) fail(409, '这轮已有验收决定。请确认新的任务修订。');
  assertTaskDependencies(state, task);
  const candidate = state.candidates.find((item) => item.id === task.currentCandidateId);
  if (candidate?.status === 'pending') fail(409, '当前已有待验收结果。若要重新交接，请先调整方向，建立新修订。');
  if (taskHasActiveRun(state, task)) fail(409, '当前交接正在执行。结束运行后再更换任务说明。');
  if (!Array.isArray(selectedMemoryIds) || selectedMemoryIds.length > 8 || new Set(selectedMemoryIds).size !== selectedMemoryIds.length) fail(400, '最多选择 8 条不同的项目资料。');
  const contextAsOf = now();
  const selectedContext = selectedMemoryIds.map((id) => {
    const entry = findRow(state.memory, id);
    if (entry.projectId !== task.projectId || !entry.shareInHandoff) fail(404, '这条项目资料不可用于交接。');
    if (entry.supersededBy || (entry.validUntil && entry.validUntil < contextAsOf)) fail(409, '资料已替代或过期，请重新选择。');
    return { id: entry.id, kind: entry.kind, title: entry.title, notes: entry.notes, source: entry.source, observedAt: entry.observedAt };
  });
  const correction = state.corrections.findLast((entry) => entry.taskId === task.id && entry.revision === task.revision);
  const plan = planningContext(state, task);
  const project = findRow(state.projects, task.projectId);
  // Generic project descriptions can contain private notes. Only onboarding collects a goal there.
  const approvedGoal = project.planning?.active?.goal;
  const fromOnboarding = !approvedGoal && state.audit.some((entry) => entry.action === 'onboarding.createProject' &&
    entry.actor === 'owner' && entry.target === project.id);
  const projectGoal = approvedGoal || (fromOnboarding ? project.description : null);
  const baselineRef = task.baselineRef ?? (plan?.dependencyCommits.length === 1 ? plan.dependencyCommits[0].commit : null);
  const envelope = record({
    schemaVersion: 1, projectId: task.projectId, taskId: task.id, revision: task.revision,
    ...(task.handoffEpoch ? { handoffEpoch: task.handoffEpoch } : {}),
    projectContext: { name: project.name, ...(!plan && projectGoal ? { goal: projectGoal } : {}) },
    title: task.title, description: task.description, criteria: task.criteria,
    baselineRef,
    allowedPaths: task.fixture ? [fixturePath] : [],
    baseline: task.fixture ? { showHints: false, theme: 'light' } : null,
    criterionRules: task.criterionRules ?? [], selectedContext, contextAsOf,
    featureContext: featureContext(state, task, baselineRef),
    ...(boundary ? { workBoundary: boundary } : {}),
    ...(correction ? { correction } : {}),
    ...(plan ? { planningContext: plan } : {}),
  });
  const maxBytes = 64 * 1024;
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > maxBytes) {
    if (!plan?.dependencyTitles) fail(413, '交接包太大，请减少项目资料。');
    delete plan.dependencyTitles;
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > maxBytes) fail(413, '交接包太大，请减少项目资料。');
  }
  const handoff = { ...envelope, inputDigest: digest(envelope) };
  state.handoffs.push(handoff);
  if (task.status === 'confirmed') task.status = 'handed_off';
  return handoff;
}

function artifact(value) {
  if (value === undefined) return null;
  if (value?.kind === 'git_commit' && Object.keys(value).length === 2 && typeof value.commit === 'string' && gitCommit.test(value.commit)) {
    return { kind: value.kind, commit: value.commit.toLowerCase() };
  }
  if (value?.kind === 'build_digest' && Object.keys(value).length === 3 && typeof value.sha256 === 'string' && sha256.test(value.sha256)) {
    return { kind: value.kind, label: text(value.label, '构建标识', 160), sha256: value.sha256.toLowerCase() };
  }
  const content = value?.content;
  if (value?.path !== fixturePath || Object.keys(value).length !== 2 || !content || Array.isArray(content) ||
    Object.keys(content).length !== 2 || typeof content.showHints !== 'boolean' || !['light', 'dark'].includes(content.theme)) {
    fail(400, '产物必须是合成 settings.json、完整 Git commit 或带 SHA-256 的构建引用。');
  }
  return { path: fixturePath, content: { showHints: content.showHints, theme: content.theme } };
}

export function authorizeGrant(state, token, { allowManagedReconciliation = false } = {}) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail(401, '缺少有效的 Agent 授权。');
  const hash = digest(token);
  const grant = state.grants.find((item) => !item.revokedAt && Date.parse(item.expiresAt) > Date.now() && fixedEqual(hash, item.tokenHash));
  if (!grant) fail(401, 'Agent 授权已失效。');
  const handoff = findRow(state.handoffs, grant.handoffId);
  const task = findRow(state.tasks, handoff.taskId);
  assertActiveHandoff(state, task, handoff);
  assertCurrent(task, handoff.revision);
  assertWorkBoundary(state, task, handoff);
  if (!(allowManagedReconciliation && grant.codexRunId)) assertLatestHandoff(state, task, handoff.id);
  if (grant.codexRunId) {
    const run = findRow(state.codexRuns, grant.codexRunId);
    if (run.status !== 'running' || run.grantId !== grant.id) fail(401, '当前受管运行授权已失效。');
    assertTaskDependencies(state, task);
    assertHandoffDependencies(state, task, handoff);
    assertCodexContinuation(state, run, evaluate);
  }
  return grant;
}

function createGrant(state, handoff, scope = {}) {
  const task = findRow(state.tasks, handoff.taskId);
  assertActiveHandoff(state, task, handoff);
  assertCurrent(task, handoff.revision);
  assertWorkBoundary(state, task, handoff);
  if (!scope.codexRunId) assertLatestHandoff(state, task, handoff.id);
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const grant = record({ handoffId: handoff.id, projectId: handoff.projectId, tokenHash: digest(token),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(), revokedAt: null, ...scope });
  state.grants.push(grant);
  return { id: grant.id, token, expiresAt: grant.expiresAt };
}

function reportContext(state, data, actor) {
  const handoff = findRow(state.handoffs, data.handoffId);
  if (actor.handoffId && actor.handoffId !== handoff.id) fail(404, '这条记录不存在或不可访问。');
  const task = findRow(state.tasks, handoff.taskId);
  if (handoff.projectId !== data.projectId || task.id !== data.taskId) fail(404, '这条记录不存在或不可访问。');
  assertActiveHandoff(state, task, handoff);
  assertCurrent(task, handoff.revision);
  assertWorkBoundary(state, task, handoff);
  if (data.revision !== handoff.revision || !fixedEqual(data.inputDigest, handoff.inputDigest)) {
    fail(409, '报告与交接快照不匹配。请重新读取当前交接的修订号和输入摘要。', 'report_snapshot_mismatch');
  }
  return { handoff, task };
}

export function observeHandoffRead(state, grant) {
  const handoff = findRow(state.handoffs, grant.handoffId);
  if (!state.audit.some((entry) => entry.action === 'handoff.read' && entry.actorId === grant.id && entry.target === handoff.id)) {
    state.audit.push(record({ action: 'handoff.read', actor: 'agent', actorId: grant.id, target: handoff.id }));
  }
  recordDiagnosisRead(state, findRow(state.tasks, handoff.taskId), handoff, grant, record);
  return handoff;
}

function submitDelivery(state, data, actor) {
  const allowed = ['schemaVersion', 'handoffId', 'projectId', 'taskId', 'revision', 'inputDigest', 'reportId', 'summary', 'artifact'];
  if (Object.keys(data).some((key) => !allowed.includes(key)) || (data.schemaVersion !== undefined && data.schemaVersion !== 1)) {
    fail(400, '报告包含未知字段或不支持的版本。');
  }
  const { handoff, task } = reportContext(state, data, actor);
  if (actor.reportId && data.reportId !== actor.reportId) fail(409, '交付编号与当前受控运行不匹配。');
  const reportId = text(data.reportId, '报告 ID', 100);
  const summary = text(data.summary, '交付说明', 4000);
  const output = artifact(data.artifact);
  const reportDigest = digest({ reportId, summary, output });
  const existing = state.deliveries.find((entry) => entry.handoffId === handoff.id && entry.reportId === reportId);
  if (existing) {
    if (existing.reportDigest !== reportDigest) fail(409, '同一报告 ID 已经用于其他内容。', 'report_id_conflict');
    return { ...existing, duplicate: true };
  }
  if (!actor.reportId) assertLatestHandoff(state, task, handoff.id);
  if (['accepted', 'needs_changes'].includes(task.status)) fail(409, '本修订已验收或退回。请使用确认后的新修订回传。');
  const delivery = record({
    handoffId: handoff.id, taskId: task.id, projectId: task.projectId, revision: handoff.revision,
    reportId, reportDigest, summary, artifact: output, source: actor.name, status: 'review_pending',
    sourceIdentity: actor.id ?? null,
  });
  state.deliveries.push(delivery);
  if (latestTaskHandoff(state, task)?.id === handoff.id && task.status !== 'accepted') task.status = 'delivered';
  return delivery;
}

function latestTaskHandoff(state, task) {
  return state.handoffs.findLast((item) => item.taskId === task.id && item.revision === task.revision && currentHandoffEpoch(task, item));
}

function assertLatestHandoff(state, task, handoffId) {
  if (latestTaskHandoff(state, task)?.id !== handoffId) {
    fail(409, '这份交接已被替换。请在任务页使用当前任务说明及新授权。', 'handoff_replaced');
  }
}

function taskHasActiveRun(state, task) {
  return state.runs.some((item) => item.taskId === task.id && item.revision === task.revision && activeRuns.has(item.status)) ||
    state.codexRuns.some((item) => item.taskId === task.id && item.revision === task.revision && currentHandoffEpoch(task, item) &&
      ['queued', 'running', 'cancelling'].includes(item.status));
}

function reportDirection(state, data, actor) {
  const allowed = ['handoffId', 'projectId', 'taskId', 'revision', 'inputDigest', 'reportId', 'approach', 'reason', 'nextAction', 'assumptions', 'decision', 'diagnosis'];
  if (Object.keys(data).some((key) => !allowed.includes(key))) fail(400, '方向汇报包含未知字段。');
  const { handoff, task } = reportContext(state, data, actor);
  assertLatestHandoff(state, task, handoff.id);
  if (typeof data.reportId !== 'string' || !directionReportId.test(data.reportId)) fail(400, '方向汇报编号无效。');
  const assumptions = data.assumptions === undefined ? [] : data.assumptions;
  if (!Array.isArray(assumptions) || assumptions.length > 6) fail(400, '最多填写 6 条待确认事项。');
  const contents = {
    approach: text(data.approach, '当前做法', 1200),
    reason: text(data.reason, '判断依据', 1200),
    nextAction: text(data.nextAction, '下一步', 800),
    assumptions: assumptions.map((item) => text(item, '待确认事项', 240)),
  };
  if (data.decision !== undefined) {
    const request = data.decision;
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).some(key => !['question', 'options'].includes(key))) fail(400, '需要负责人决定的事项格式有误。');
    const options = request.options ?? [];
    if (!Array.isArray(options) || options.length > 6) fail(400, '最多提供 6 个备选项。');
    contents.decision = { question: text(request.question, '需要决定的问题', 500),
      options: options.map(option => text(option, '备选项', 160)) };
  }
  if (data.diagnosis !== undefined) contents.diagnosis = validateDiagnosisReport(state, task, handoff, data.diagnosis, fail);
  const reportDigest = digest(contents);
  const existing = state.directionReports.find((entry) => entry.handoffId === handoff.id && entry.reportId === data.reportId);
  if (existing) {
    if (existing.reportDigest !== reportDigest) fail(409, '同一汇报编号已用于其他内容。', 'report_id_conflict');
    return { ...existing, duplicate: true };
  }
  if (['accepted', 'needs_changes'].includes(task.status)) fail(409, '当前修订已验收或退回，请检查任务状态。');
  if (contents.decision && state.directionReports.some(entry => entry.handoffId === handoff.id && entry.decision && !entry.answer)) {
    fail(409, '这份交接已有一个问题在等负责人答复。', 'owner_decision_pending');
  }
  const entry = record({ projectId: task.projectId, taskId: task.id, handoffId: handoff.id, revision: handoff.revision,
    reportId: data.reportId, reportDigest, ...contents, source: 'agent' });
  state.directionReports.push(entry);
  return entry;
}

export function readOwnerDecisions(state, handoffId) {
  const handoff = findRow(state.handoffs, handoffId);
  const closed = ['accepted', 'needs_changes'].includes(findRow(state.tasks, handoff.taskId).status);
  return state.directionReports.filter(entry => entry.handoffId === handoffId && entry.decision).slice(-12)
    .map(({ id, revision, decision, answer, createdAt }) => ({
      id, revision, ...decision, status: answer ? 'answered' : closed ? 'closed' : 'waiting', answer: answer ?? null, createdAt,
    }));
}

function answerDecision(state, data) {
  if (Object.keys(data).some(key => !['id', 'expectedRevision', 'answer'].includes(key))) fail(400, '负责人答复包含未知字段。');
  const entry = findRow(state.directionReports, data.id);
  if (!entry.decision) fail(404, '这条汇报没有待决定事项。');
  const handoff = findRow(state.handoffs, entry.handoffId);
  const task = findRow(state.tasks, entry.taskId);
  assertActiveHandoff(state, task, handoff);
  assertCurrent(task, data.expectedRevision);
  assertLatestHandoff(state, task, handoff.id);
  assertWorkBoundary(state, task, handoff);
  const response = text(data.answer, '你的决定', 1200);
  if (entry.answer?.text === response) return { ...entry, duplicate: true };
  if (entry.answer || ['accepted', 'needs_changes'].includes(task.status)) fail(409, '这条待决定事项已结束。');
  entry.answer = { text: response, at: now() };
  return entry;
}

function setTaskDiagnosis(state, data) {
  const allowed = ['taskId', 'handoffId', 'expectedRevision', 'expectedRoundId', 'enabled'];
  if (Object.keys(data).some(key => !allowed.includes(key)) || typeof data.enabled !== 'boolean' ||
      (data.expectedRoundId !== null && (typeof data.expectedRoundId !== 'string' || !data.expectedRoundId))) {
    fail(400, '深度排查设置含有未知字段或格式无效。');
  }
  const task = findRow(state.tasks, data.taskId);
  const handoff = findRow(state.handoffs, data.handoffId);
  if (handoff.taskId !== task.id || handoff.projectId !== task.projectId) fail(404, '这条记录不存在或不可访问。');
  assertActiveHandoff(state, task, handoff);
  assertCurrent(task, data.expectedRevision);
  assertLatestHandoff(state, task, handoff.id);
  assertWorkBoundary(state, task, handoff);
  assertTaskDependencies(state, task);
  assertHandoffDependencies(state, task, handoff);
  return setDiagnosisRound(state, task, handoff, data, { fail, record, now });
}

function refreshCandidateGate(state, candidate, task) {
  candidate.gate = evaluate(state, candidate, task);
}

function attachmentCapacity(state, count, bytes) {
  if (state.attachments.length + count > 100) return '工作区附件数量已到上限。';
  if (state.attachments.reduce((total, file) => total + file.size, 0) + bytes > 25 * 1024 * 1024) {
    return '工作区附件已达到 25 MiB 备份容量上限。';
  }
  return null;
}

export function attachEvidence(state, evidenceId, metadata, actor = { name: 'owner' }) {
  const entry = findRow(state.evidence, evidenceId);
  const { candidate, task } = getCandidate(state, entry.candidateId);
  if (entry.source === intakeReviewSource && (actor.name !== 'intake_reviewer' || entry.sourceIdentity !== actor.id)) {
    fail(409, '独立复查的凭据只能由当前复查回执登记。');
  }
  const files = state.attachments.filter((file) => file.evidenceId === evidenceId);
  if (files.length >= 3) fail(409, '此观察的附件数量已到上限。');
  const capacity = attachmentCapacity(state, 1, metadata.size);
  if (capacity) fail(409, capacity);
  const attachment = { ...metadata, evidenceId, candidateId: candidate.id, projectId: task.projectId };
  state.attachments.push(attachment);
  state.audit.push(record({ action: 'evidence.attachment', actor: actor.name, ...(actor.id && { actorId: actor.id }), target: attachment.id }));
  addEvidence(state, candidate, task, []);
  return attachment;
}

function memoryFields(state, data) {
  const prior = data.supersedesId ? findRow(state.memory, data.supersedesId) : null;
  const project = findRow(state.projects, data.projectId);
  assertActiveProject(project);
  if (prior && (prior.projectId !== project.id || prior.supersededBy)) fail(409, '请选择该项目尚未替代的资料。');
  const observedAt = observationTime(data.observedAt);
  let validUntil = null;
  if (data.validUntil) {
    const expires = new Date(data.validUntil);
    if (typeof data.validUntil !== 'string' || !data.validUntil.endsWith('Z') || !Number.isFinite(expires.valueOf()) || expires.toISOString() <= observedAt) fail(400, '资料截止时间必须晚于观察时间。');
    validUntil = expires.toISOString();
  }
  const entry = record({ projectId: project.id, kind: checkChoices(data.kind, ['note', 'decision', 'observation'], '资料类型'),
    title: text(data.title, '标题', 160), notes: text(data.notes, '内容', 5000), source: text(data.source, '来源', 500), observedAt, validUntil,
    shareInHandoff: data.shareInHandoff === true, supersedesId: prior?.id ?? null, supersededBy: null });
  state.memory.push(entry);
  if (prior) prior.supersededBy = entry.id;
  return entry;
}

function newestReleaseFacts(group) {
  if (!group.length) return null;
  const observedAt = group.map(event => event.observedAt ?? event.createdAt).sort().at(-1);
  const recent = group.filter(event => (event.observedAt ?? event.createdAt) === observedAt);
  const outcomes = new Set(recent.map(event => event.outcome ?? event.status ?? 'observed'));
  const versions = new Set(recent.map(event => event.runningVersion).filter(Boolean));
  const candidates = new Set(recent.map(event => event.candidateId).filter(Boolean));
  const outcome = [...outcomes][0];
  const conflict = outcomes.size > 1 || versions.size > 1 || (outcome === 'published' && candidates.size > 1);
  return { observedAt, outcome: conflict ? 'conflict' : outcome, observationIds: recent.map(event => event.id) };
}

export function currentReleaseObservations(releases) {
  const groups = new Map();
  for (const event of releases) {
    const key = JSON.stringify([event.projectId, event.environment]);
    const group = groups.get(key) ?? [];
    group.push(event);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const deployments = [], observations = [];
    for (const event of group) {
      const outcome = event.outcome ?? event.status;
      if (outcome === 'published' || outcome === 'reverted') deployments.push(event);
      else observations.push(event);
    }
    const deployment = newestReleaseFacts(deployments);
    const observation = newestReleaseFacts(observations);
    const latest = observation && (!deployment || observation.observedAt > deployment.observedAt) ? observation : deployment;
    return { projectId: group[0].projectId, environment: group[0].environment, ...latest, deployment, observation };
  });
}

function addEvidence(state, candidate, task, entries) {
  for (const entry of entries) state.evidence.push(entry);
  const gate = evaluate(state, candidate, task);
  if (candidate.status === 'accepted' && (gate.status !== 'ready' || gate.digest !== candidate.gate?.digest)) {
    candidate.status = 'pending';
    task.status = 'delivered';
  }
  candidate.gate = gate;
  return candidate;
}

function checkRun(state, data, expected = 'running') {
  const run = findRow(state.runs, data.id);
  if (run.status !== expected) fail(409, '运行状态已变化。');
  if (expected === 'running' && !fixedEqual(run.attemptToken, data.attemptToken)) fail(409, '此次运行令牌已失效。');
  assertActiveHandoff(state, findRow(state.tasks, run.taskId), findRow(state.handoffs, run.handoffId));
  assertCurrent(findRow(state.tasks, run.taskId), run.revision);
  return run;
}

function staleRuns(state, taskIds) {
  staleCodexRuns(state, taskIds);
  for (const run of state.runs.filter((item) => taskIds.includes(item.taskId) && activeRuns.has(item.status))) {
    if (run.status === 'running' && run.mode === 'ollama') run.capacityUnconfirmed = true;
    run.status = 'stale';
    run.reason = '任务修订或委托范围已更新。';
    delete run.attemptToken;
  }
}

function confirmTask(state, task, data, intake = false) {
  assertActiveTask(state, task);
  if (task.revision !== data.expectedRevision) fail(409, '任务已更新，请刷新再确认。');
  if (task.scopeHold && data.description === undefined && data.criteria === undefined) {
    fail(409, '请根据新委托范围检查并提交任务说明或验收标准。');
  }
  const nextCriteria = data.criteria === undefined ? task.criteria : criteria(data.criteria);
  if (!nextCriteria.length) fail(400, '至少提供一条验收标准。');
  const priorRules = task.criterionRules ?? [];
  if (data.criterionRules === undefined && priorRules.some((rule) => !nextCriteria.includes(rule.criterion))) {
    if (task.scopeHold) fail(409, '保留原证据条目，或在本表单选择明确移除被新范围替换的证据条件。');
    fail(409, '这项标准绑定了专门的证据条件。请先在任务设置中将该项切换为通用证据，再修改标准。');
  }
  const nextRules = data.criterionRules === undefined ? priorRules : criterionRules(data.criterionRules, nextCriteria, intake);
  const description = data.description === undefined ? task.description : text(data.description, '任务说明', 4000, true);
  const title = data.title === undefined ? task.title : text(data.title, '任务标题', 140);
  if (task.status !== 'inbox') {
    (task.history ??= []).push({ revision: task.revision, title: task.title, description: task.description, criteria: task.criteria,
      baselineRef: task.baselineRef ?? null, criterionRules: task.criterionRules ?? [], at: now(),
      ...(task.workScope !== undefined && { featureId: task.featureId ?? null, workScope: task.workScope, workKind: task.workKind }) });
    task.revision++;
  }
  task.scopeHold = false;
  if (task.pendingCommercialScope) {
    task.engagementId = task.pendingCommercialScope.engagementId;
    task.commercialScopeRevision = task.pendingCommercialScope.revision;
    delete task.pendingCommercialScope;
  }
  task.currentCandidateId = null;
  task.status = 'confirmed';
  task.title = title;
  task.description = description;
  task.criteria = nextCriteria;
  if (data.baselineRef !== undefined) task.baselineRef = reference(data.baselineRef);
  task.criterionRules = nextRules;
  staleRuns(state, [task.id]);
  return task;
}

function changeWorkBoundary(state, task, data) {
  assertActiveTask(state, task);
  if (task.revision !== data.expectedRevision) fail(409, '任务已变化，请刷新后再设置功能范围。');
  const feature = data.featureId == null ? null : findRow(state.features, data.featureId);
  if (feature && feature.projectId !== task.projectId) fail(404, '该项目中不存在此功能。');
  if (feature && (feature.kind !== 'feature' || state.features.some(node => node.parentId === feature.id))) {
    fail(409, workBoundaryMessages.leaf);
  }
  const workScope = data.workScope === undefined ? task.workScope ?? '' : text(data.workScope, '本次修改范围', 1200, true);
  const workKind = checkChoices(data.workKind ?? task.workKind ?? 'feature', ['feature', 'integration'], '任务类型');
  if ((task.featureId ?? null) === (feature?.id ?? null) && (task.workScope ?? '') === workScope && (task.workKind ?? 'feature') === workKind) return task;
  if (task.scopeHold) fail(409, '先确认新的委托范围，再修改功能与交付边界。');
  if (hasUnsettledWork(state, new Set([task.id]))) fail(409, '请先在本机确认当前运行及接续均已停止。');
  if (task.status === 'inbox') task.revision++;
  else confirmTask(state, task, { expectedRevision: task.revision });
  Object.assign(task, { featureId: feature?.id ?? null, workScope, workKind });
  return task;
}

function correctTask(state, data) {
  const allowed = ['id', 'expectedRevision', 'direction', 'reason', 'previousHandoffId', 'selectedMemoryIds', 'criteria', 'description', 'criterionRules', 'progressDeliveryId', 'workScope', 'retainedConstraints', 'reviewAttachmentIds'];
  if (Object.keys(data).some((key) => !allowed.includes(key))) fail(400, '纠偏请求包含未知字段。');
  const task = findRow(state.tasks, data.id);
  assertCurrent(task, data.expectedRevision);
  const fromRevision = task.revision;
  let previousHandoff;
  if (data.previousHandoffId !== undefined) {
    previousHandoff = findRow(state.handoffs, data.previousHandoffId);
    if (previousHandoff.taskId !== task.id || previousHandoff.projectId !== task.projectId) fail(404, '该任务中不存在此交接。');
    if (previousHandoff.revision !== fromRevision) fail(409, '上一交接已过期，请刷新任务状态。');
    assertLatestHandoff(state, task, previousHandoff.id);
  }
  const retained = data.retainedConstraints ?? [];
  const available = priorConstraints(previousHandoff?.correction);
  if (!Array.isArray(retained) || new Set(retained).size !== retained.length || retained.some(item => !available.includes(item))) {
    fail(400, '只能沿用上一份交接中明确选择的要求。');
  }
  const review = returnedReview(state, task, previousHandoff, data.reviewAttachmentIds ?? []);
  const direction = text(data.direction, '纠偏方向', 1600);
  const reason = text(data.reason, '纠偏说明', 2600, true);
  const workScope = data.workScope === undefined ? task.workScope : text(data.workScope, '本次修改范围', 1200);
  if (data.workScope !== undefined && findRow(state.projects, task.projectId).structureMode !== 'modular') fail(400, '此项目未按功能推进。');
  if (workScope !== task.workScope && hasUnsettledWork(state, new Set([task.id]))) {
    fail(409, '请先在本机确认当前运行及接续均已停止。');
  }
  let priorProgress;
  if (data.progressDeliveryId) {
    const delivery = findRow(state.deliveries, data.progressDeliveryId);
    if (delivery.taskId !== task.id || delivery.projectId !== task.projectId || delivery.revision !== fromRevision ||
        delivery.handoffId !== data.previousHandoffId) fail(409, '请从当前交接的回报中选择要带入的进展。');
    priorProgress = { deliveryId: delivery.id, revision: delivery.revision, source: delivery.source, summary: delivery.summary, artifact: delivery.artifact };
  }
  confirmTask(state, task, { expectedRevision: fromRevision, description: data.description, criteria: data.criteria, criterionRules: data.criterionRules });
  if (data.workScope !== undefined) task.workScope = workScope;
  const correction = record({ projectId: task.projectId, taskId: task.id, fromRevision, revision: task.revision, direction, reason,
    ...(data.previousHandoffId ? { previousHandoffId: data.previousHandoffId } : {}), ...(priorProgress && { priorProgress }),
    ...(retained.length && { retainedConstraints: retained }), ...(review && { returnedReview: review }), source: 'owner' });
  state.corrections.push(correction);
  const handoff = createHandoff(state, task, data.selectedMemoryIds);
  return { task, handoff, correction };
}

function returnedReview(state, task, previousHandoff, attachmentIds) {
  if (!Array.isArray(attachmentIds) || attachmentIds.length > 8 || new Set(attachmentIds).size !== attachmentIds.length) {
    fail(400, '每次退修最多选择 8 个不同的证据附件。');
  }
  const candidate = state.candidates.find(item => item.id === task.currentCandidateId && item.status === 'returned' &&
    item.projectId === task.projectId && item.taskId === task.id && item.revision === task.revision);
  const delivery = candidate && state.deliveries.find(item => item.id === candidate.deliveryId);
  if (!previousHandoff || delivery?.handoffId !== previousHandoff.id) {
    if (attachmentIds.length) fail(404, '可分享的退修证据不属于当前交接。');
    return null;
  }
  const decision = candidate.decisions.at(-1);
  if (decision?.decision !== 'return') return null;
  const failedChecks = failedReviewChecks(candidate).map(({ criterion, source, environment, evidenceId, reason }) => ({
    criterion, source, environment, ...(evidenceId && { evidenceId }), reason: (reason ?? '').slice(0, 500),
  }));
  const failedIds = new Set(failedChecks.map(check => check.evidenceId).filter(Boolean));
  const attachments = attachmentIds.map(id => {
    const file = findRow(state.attachments, id);
    if (file.projectId !== task.projectId || file.candidateId !== candidate.id || !failedIds.has(file.evidenceId)) {
      fail(404, '附件不属于本次被退回的失败项。');
    }
    const { filename, evidenceId, contentType, sha256, size } = file;
    return { id, filename, evidenceId, contentType, sha256, size };
  });
  return { candidateId: candidate.id, revision: candidate.revision, decisionId: decision.id, failedChecks, attachments };
}

const workerActions = new Set(['run.claim', 'run.step', 'run.finish', 'run.fail']);
const agentActions = new Set(['delivery.submit', 'direction.report']);

function createCandidate(state, delivery, task, { activate = true } = {}) {
  assertActiveTask(state, task);
  assertCurrent(task, delivery.revision);
  if (!delivery.artifact) fail(409, '此交付只有报告，附上有效产物后才能建立候选。');
  const existing = state.candidates.find((item) => item.deliveryId === delivery.id);
  if (existing) return existing;
  if (['accepted', 'needs_changes'].includes(task.status)) fail(409, '本修订已有验收决定。请确认新修订后再登记候选。');
  const candidate = record({ projectId: task.projectId, taskId: task.id, revision: task.revision, deliveryId: delivery.id,
    digest: digest(delivery.artifact), status: 'pending', decisions: [], label: `RC${state.candidates.filter((item) => item.taskId === task.id).length + 1}` });
  candidate.gate = evaluate(state, candidate, task);
  state.candidates.push(candidate);
  if (activate) {
    task.currentCandidateId = candidate.id;
    task.status = 'delivered';
  }
  return candidate;
}

const intakeTaskHelpers = { createHandoff, confirmTask: (state, task, data) => confirmTask(state, task, data, true) };

export function processIntakeReceipt(state, config, receiptId, { saveAttachment } = {}) {
  return consumeIntakeReceipt(state, config, receiptId, {
    ...intakeTaskHelpers, createCandidate, evaluate, saveAttachment,
    submitDelivery(snapshot, data, actor) {
      assertLatestHandoff(snapshot, findRow(snapshot.tasks, data.taskId), data.handoffId);
      return submitDelivery(snapshot, data, actor);
    },
    reviewAttachmentCapacity(snapshot, checks) {
      const bytes = checks.reduce((total, check) => total + Buffer.byteLength(check.evidence, 'utf8'), 0);
      return attachmentCapacity(snapshot, checks.length, bytes);
    },
    addReviewEvidence(snapshot, candidate, task, check, reviewer, metadata) {
      const observation = record({ candidateId: candidate.id, criterion: check.criterion, result: check.status,
        notes: check.evidence.slice(0, 1600), environment: config.reviewEnvironment ?? intakeReviewEnvironment,
        source: intakeReviewSource, sourceIdentity: reviewer });
      snapshot.evidence.push(observation);
      attachEvidence(snapshot, observation.id, metadata, { name: 'intake_reviewer', id: reviewer });
    },
  });
}

export function recoverInterruptedIntake(state, config, data) {
  return reopenInterruptedIntake(state, config, data, intakeTaskHelpers);
}

function guardIntakeWriter(state, action, data, config) {
  const changingTrackedTask = ['task.confirm', 'task.correct', 'task.rename', 'task.setFeature'].includes(action) &&
    intakeRequestForTask(state, data.id);
  const changingTrackedScope = action === 'engagement.change' && Array.isArray(data.affectedTaskIds) &&
    data.affectedTaskIds.some((id) => intakeRequestForTask(state, id));
  if (changingTrackedTask || changingTrackedScope) {
    fail(409, '该任务由已登记的项目主控派工。请从真实交付试点补充要求。');
  }
  let taskId;
  if (action === 'grant.create') taskId = findRow(state.handoffs, data.handoffId).taskId;
  else if (action === 'codex.resume') taskId = findRow(state.codexRuns, data.id).taskId;
  else if (action === 'run.approve') taskId = findRow(state.runs, data.id).taskId;
  else if (['codex.start', 'run.create', 'handoff.create', 'delivery.submit'].includes(action)) taskId = data.taskId;
  else if (action === 'candidate.create') taskId = findRow(state.deliveries, data.deliveryId).taskId;
  if (taskId && (intakeRequestForTask(state, taskId) ||
      config?.projectId && state.tasks.some((task) => task.id === taskId && task.projectId === config.projectId))) {
    fail(409, '该隔离任务由已登记的项目主控派工，请在真实交付试点继续。');
  }
}

function recordFixtureEvidence(state, candidate, task, checks) {
  const entries = checks.map(({ criterion, result, reason }) => record({ candidateId: candidate.id, criterion,
    result, notes: reason, source: 'local_check', environment: 'local-fixture' }));
  return addEvidence(state, candidate, task, entries);
}

function prepareRun(state, task, mode, model, retry = {}) {
  const handoff = createHandoff(state, task);
  const run = record({ taskId: task.id, projectId: task.projectId, revision: task.revision, handoffId: handoff.id,
    handoffDigest: handoff.inputDigest, mode, input: handoff, steps: [], status: 'awaiting_approval', model, ...retry });
  state.runs.push(run);
  return run;
}

function finishSyntheticRework(state, run, task, delivery, review) {
  const candidate = createCandidate(state, delivery, task);
  recordFixtureEvidence(state, candidate, task, review.checks);
  run.candidateId = candidate.id;
  if (candidate.gate.status === 'ready') {
    run.reason = '固定复查已通过，等待负责人验收。';
    return;
  }
  if (run.retryOf || candidate.gate.status !== 'blocked') {
    run.status = 'failed';
    run.reason = '复查仍不满足条件，请核对证据。';
    return;
  }

  run.status = 'reworked';
  run.reason = '固定复查发现技术失败，已登记一次返工。';
  candidate.status = 'returned';
  confirmTask(state, task, { expectedRevision: task.revision });
  const retry = prepareRun(state, task, reworkMode, null, {
    retryOf: run.id, requirementRevision: run.requirementRevision,
    priorFailure: { candidateId: candidate.id, candidateDigest: candidate.digest,
      checks: candidate.gate.checks.filter(check => check.status === 'failed') },
    approvedAt: run.approvedAt, status: 'queued',
  });
  run.retryRunId = retry.id;
  state.audit.push(record({ action: 'run.rework', actor: 'worker', actorId: run.id, target: retry.id }));
}

export function applyAction(state, action, data, actor, options = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, '请求内容无效。');
  if (actor.name?.startsWith('intake_') && (actor.name !== 'intake_coordinator' || action !== 'task.create')) fail(404, '操作不可用。');
  if (actor.name === 'codex_worker' && !action.startsWith('codex.')) fail(404, '操作不可用。');
  if (actor.name === 'worker' ? !workerActions.has(action) : workerActions.has(action)) fail(404, '操作不可用。');
  if ((actor.name === 'agent' && !agentActions.has(action)) || (actor.name !== 'agent' && action === 'direction.report')) fail(404, '操作不可用。');
  guardIntakeWriter(state, action, data, options.intake);
  let result;
  switch (action) {
    case 'intake.submit':
    case 'intake.revise': {
      if (actor.name !== 'owner') fail(404, '操作不可用。');
      result = handleIntakeOwner(state, action, data, options.intake, {
        ...intakeTaskHelpers, createTask: (input) => applyAction(state, 'task.create', input,
          { name: 'intake_coordinator', id: options.intake?.controllerId }),
      });
      break;
    }
    case 'project.create': {
      const structure = checkChoices(data.structureMode ?? 'simple', ['simple', 'modular'], '项目推进方式');
      result = record({ name: text(data.name, '项目名称', 100), type: text(data.type, '项目类型', 60, true) || '个人项目', description: text(data.description, '项目简介', 1500, true),
        ...(structure === 'modular' && { structureMode: structure }) });
      state.projects.push(result);
      break;
    }
    case 'project.enableModular': {
      const project = findRow(state.projects, data.id);
      assertActiveProject(project);
      if (project.onboardingExample) fail(409, '请在自己的项目使用按功能推进。');
      if (options.intake?.projectId === project.id) fail(409, '请在自己的项目使用按功能推进，隔离试点的执行范围已固定。');
      if (project.structureMode === 'modular') { result = { ...project, duplicate: true }; break; }
      if (data.expectedManagementRevision !== (project.managementRevision ?? 0)) fail(409, '项目已变化，请刷新后再启用。');
      if (hasUnsettledWork(state, new Set(state.tasks.filter(task => task.projectId === project.id).map(task => task.id)))) {
        fail(409, '请先在本机确认项目中的运行均已停止。');
      }
      project.structureMode = 'modular';
      project.managementRevision = (project.managementRevision ?? 0) + 1;
      result = project;
      break;
    }
    case 'project.rename': result = renameProject(findRow(state.projects, data.id), data, text(data.name, '项目名称', 100)); break;
    case 'project.activity': result = setActivity(state, findRow(state.projects, data.id), data, 'project'); break;
    case 'task.activity': result = setActivity(state, findRow(state.tasks, data.id), data, 'task'); break;
    case 'task.rename': {
      const task = findRow(state.tasks, data.id);
      assertActiveTask(state, task);
      if (task.revision !== data.expectedRevision) fail(409, '任务修订已更新，请刷新后重试。');
      const title = text(data.title, '任务标题', 140);
      if (task.title !== title && task.status === 'inbox') {
        (task.history ??= []).push({ revision: task.revision, title: task.title, description: task.description,
          criteria: task.criteria, at: now(), baselineRef: task.baselineRef ?? null, criterionRules: task.criterionRules ?? [] });
        task.title = title;
        task.revision++;
      } else if (task.title !== title) confirmTask(state, task, { expectedRevision: task.revision, title });
      result = task;
      break;
    }
    case 'memory.add': result = memoryFields(state, data); break;
    case 'task.create': {
      const project = findRow(state.projects, data.projectId);
      assertActiveProject(project);
      const feature = data.featureId == null ? null : findRow(state.features, data.featureId);
      if (feature && feature.projectId !== project.id) fail(404, '该项目中不存在此功能。');
      const items = criteria(data.criteria);
      if (data.prepareHandoff === true) {
        if (actor.name !== 'owner' || project.structureMode === 'modular') fail(409, '只可在简单项目中同时准备交接。');
        if (!items.length) fail(400, '先填写至少一项完成标准，再准备交接。');
      }
      const workScope = text(data.workScope, '本次修改范围', 1200, true);
      const workKind = checkChoices(data.workKind ?? 'feature', ['feature', 'integration'], '任务类型');
      result = record({ projectId: project.id, title: text(data.title, '任务标题', 140),
        description: text(data.description, '任务说明', 4000, true), criteria: items, baselineRef: reference(data.baselineRef),
        ...(feature ? { featureId: feature.id } : {}),
        ...(project.structureMode === 'modular' && { workScope, workKind }),
        criterionRules: criterionRules(data.criterionRules ?? [], items), status: 'inbox', revision: 1, scopeHold: false, history: [] });
      state.tasks.push(result);
      if (data.prepareHandoff === true) {
        applyAction(state, 'handoff.create', { taskId: result.id, confirmDraftRevision: result.revision }, actor, options);
      }
      break;
    }
    case 'task.confirm': result = confirmTask(state, findRow(state.tasks, data.id), data); break;
    case 'task.correct': result = correctTask(state, data); break;
    case 'task.diagnosis.set': {
      if (actor.name !== 'owner') fail(404, '操作不可用。');
      result = setTaskDiagnosis(state, data);
      break;
    }
    case 'task.setFeature': {
      const task = findRow(state.tasks, data.id);
      result = findRow(state.projects, task.projectId).structureMode === 'modular'
        ? changeWorkBoundary(state, task, data) : handleFeature(state, action, data);
      break;
    }
    case 'handoff.create': {
      const task = findRow(state.tasks, data.taskId);
      if (data.confirmDraftRevision !== undefined) {
        if (actor.name !== 'owner') fail(404, '操作不可用。');
        if (task.status !== 'inbox') fail(409, '任务已更新，请刷新后再准备任务说明。');
        applyAction(state, 'task.confirm', { id: task.id, expectedRevision: data.confirmDraftRevision }, actor, options);
      }
      result = createHandoff(state, task, data.selectedMemoryIds);
      break;
    }
    case 'delivery.submit': result = submitDelivery(state, data, actor); break;
    case 'delivery.receive': {
      if (actor.name !== 'owner') fail(404, '操作不可用。');
      const delivery = applyAction(state, 'delivery.submit', data, actor, options);
      const task = findRow(state.tasks, delivery.taskId);
      let candidate = state.candidates.find((item) => item.deliveryId === delivery.id);
      if (!candidate && !delivery.duplicate && delivery.artifact && !task.currentCandidateId && !taskHasActiveRun(state, task)) {
        candidate = applyAction(state, 'candidate.create', { deliveryId: delivery.id }, actor, options);
      }
      result = { id: delivery.id, candidateId: candidate && candidate.id === task.currentCandidateId ? candidate.id : null,
        duplicate: delivery.duplicate ?? false };
      break;
    }
    case 'direction.report': result = reportDirection(state, data, actor); break;
    case 'direction.answer': {
      if (actor.name !== 'owner') fail(403, '只有负责人可以回答待决定事项。');
      result = answerDecision(state, data);
      break;
    }
    case 'candidate.create': {
      const delivery = findRow(state.deliveries, data.deliveryId);
      const task = findRow(state.tasks, delivery.taskId);
      const prior = state.candidates.find((item) => item.deliveryId === delivery.id);
      const selecting = Object.hasOwn(data, 'expectedCandidateId');
      if (selecting) {
        if (actor.name !== 'owner') fail(404, '操作不可用。');
        if ((task.currentCandidateId ?? null) !== data.expectedCandidateId) fail(409, '当前验收版本已变化，请刷新后再选择。');
        if (['accepted', 'needs_changes'].includes(task.status) || (prior && prior.status !== 'pending')) {
          fail(409, '这轮已有验收决定。请开始新一轮。');
        }
      }
      if (!prior || selecting) {
        assertWorkBoundary(state, task, findRow(state.handoffs, delivery.handoffId));
        assertLatestHandoff(state, task, delivery.handoffId);
        if (taskHasActiveRun(state, task)) fail(409, '当前任务仍在运行，请等运行结束后再开始验收。');
      }
      if (state.codexRuns.some((item) => item.reportId === delivery.reportId && item.handoffId === delivery.handoffId && item.status !== 'succeeded')) {
        fail(409, '受管交付需要完成提交和测试复核后才能建立候选。');
      }
      result = createCandidate(state, delivery, task);
      if (selecting && prior) task.currentCandidateId = result.id;
      break;
    }
    case 'candidate.check': {
      const { candidate, task } = getCandidate(state, data.id);
      if (!task.fixture || !fixtureCriteria.every((criterion) => task.criteria.includes(criterion))) fail(409, '内置检查只用于演示配置的固定验收项。');
      const savedArtifact = findRow(state.deliveries, candidate.deliveryId).artifact;
      if (!savedArtifact.content) fail(409, '这份候选是引用产物，需记录人工验证。');
      result = recordFixtureEvidence(state, candidate, task, checkFixture(savedArtifact));
      break;
    }
    case 'evidence.add': {
      const { candidate, task } = getCandidate(state, data.candidateId);
      if (!task.criteria.includes(data.criterion)) fail(400, '验收项不属于当前修订。');
      const rule = task.criterionRules?.find((item) => item.criterion === data.criterion);
      if (rule?.source === managedCheckSource) {
        fail(409, '本项由 QJH DevHub 受管复跑验证。请在运行记录查看结果。');
      }
      if (rule?.source === intakeReviewSource) fail(409, '本项证据由已登记的独立复查员返回。');
      const environment = text(data.environment, '实际检查环境', 100, !rule) || 'desktop-review';
      const observationOnly = rule && (rule.source !== 'owner_observation' || rule.environment !== environment);
      const entry = record({ candidateId: candidate.id, criterion: data.criterion,
        result: checkChoices(data.result, ['pass', 'fail'], '结果'), notes: text(data.notes, '实际观察', 2600),
        environment, source: 'owner_observation', ...(observationOnly && { observationOnly: true }) });
      addEvidence(state, candidate, task, [entry]);
      result = entry;
      break;
    }
    case 'candidate.decide': {
      const { candidate, task } = getCandidate(state, data.id);
      const decision = checkChoices(data.decision, ['accept', 'return'], '决定');
      const intakeReady = intakeAcceptance(state, task, candidate.id);
      if (intakeReady !== null && actor.name !== 'owner') fail(409, '交付只可由负责人接受或退回。');
      if (decision === 'accept') {
        assertTaskDependencies(state, task);
        const delivery = findRow(state.deliveries, candidate.deliveryId);
        if (candidate.status === 'pending') assertWorkBoundary(state, task, findRow(state.handoffs, delivery.handoffId));
        if (candidate.status === 'pending' && latestTaskHandoff(state, task)) assertLatestHandoff(state, task, delivery.handoffId);
        assertHandoffDependencies(state, task, findRow(state.handoffs, delivery.handoffId));
      }
      const gate = evaluate(state, candidate, task, options.verifiedAttachmentIds);
      if (decision === 'accept' && gate.status !== 'ready') fail(409, '还有阻断或未完成的证据。');
      if ((decision === 'accept' || data.expectedGateDigest) && data.expectedGateDigest !== gate.digest) {
        fail(409, '证据已变化，请刷新后重新判断。');
      }
      const previous = candidate.decisions.at(-1);
      if (decision === 'accept' && candidate.status === 'accepted' && previous?.decision === 'accept' && previous.gateDigest === gate.digest) {
        result = { ...candidate, duplicate: true };
        break;
      }
      if (decision === 'accept' && intakeReady === false) fail(409, '请先等当前候选的独立复查完成。');
      const reason = text(data.reason, '决定理由', 2600);
      if (candidate.status === 'returned' && decision === 'return' && previous?.decision === 'return' &&
          previous.gateDigest === gate.digest && previous.reason === reason) {
        result = { ...candidate, duplicate: true };
        break;
      }
      if (['returned', 'accepted'].includes(candidate.status)) fail(409, '这份候选已有验收决定，请刷新任务；如需继续修改，请确认新修订。');
      const decisionRecord = record({ decision, reason, gateDigest: gate.digest, revision: task.revision });
      candidate.decisions.push(decisionRecord);
      candidate.status = decision === 'accept' ? 'accepted' : 'returned';
      candidate.gate = gate;
      task.status = decision === 'accept' ? 'accepted' : 'needs_changes';
      if (decision === 'accept') queueApprovedSuccessor(state, candidate, decisionRecord,
        (payload, continuation) => applyAction(state, 'codex.start', payload, actor, { ...options, continuation }));
      result = candidate;
      break;
    }
    case 'candidate.verify': {
      const { candidate, task } = getCandidate(state, data.id);
      const gate = evaluate(state, candidate, task, options.verifiedAttachmentIds);
      if (candidate.status === 'accepted' && gate.status !== 'ready') {
        candidate.status = 'pending';
        task.status = 'delivered';
      }
      candidate.gate = gate;
      result = candidate;
      break;
    }
    case 'release.observe': {
      const candidate = data.candidateId == null ? null : getCandidate(state, data.candidateId, false).candidate;
      const projectId = candidate?.projectId ?? findRow(state.projects, data.projectId).id;
      if (data.projectId !== undefined && data.projectId !== projectId) fail(404, '此项目没有该候选。');
      if (!candidate && !data.observedAt) fail(400, '补录历史观察需要实际观察时间。');
      const outcome = checkChoices(data.outcome ?? 'observed', ['published', 'reverted', 'observed'], '观察状态');
      result = record({ projectId, candidateId: candidate?.id ?? null, candidateDigest: candidate?.digest ?? null,
        environment: text(data.environment, '实际环境', 100), notes: text(data.notes, '实际发布观察', 2600),
        source: candidate ? 'owner_observation' : 'owner_historical_record',
        observedAt: observationTime(data.observedAt), outcome,
        runningVersion: text(data.runningVersion, '观察到的运行版本', 200, true),
        sourceRef: text(data.sourceRef, '凭据或来源说明', 500, Boolean(candidate) && outcome === 'observed') });
      state.releases.push(result);
      break;
    }
    case 'grant.create': {
      const handoff = findRow(state.handoffs, data.handoffId);
      result = createGrant(state, handoff);
      break;
    }
    case 'grant.revoke': {
      const grant = findRow(state.grants, data.id);
      grant.revokedAt ??= now();
      result = { id: grant.id, revokedAt: grant.revokedAt };
      break;
    }
    case 'run.create': {
      const task = findRow(state.tasks, data.taskId);
      const mode = checkChoices(data.mode, ['fixture', 'ollama', reworkMode], '运行模式');
      if (!task.fixture) fail(409, '受控编排只允许演示环境中的合成配置任务。');
      if (mode === reworkMode && (actor.name !== 'owner' || !options.syntheticRework || !isReworkFixture(task) ||
          findRow(state.projects, task.projectId).onboardingExample || ['accepted', 'needs_changes'].includes(task.status))) {
        fail(409, '自动退修只用于已启用试点的固定演示配置任务。');
      }
      if (mode === 'ollama' && !options.model) fail(409, '本机真实模型未启用或未固定模型摘要。');
      result = prepareRun(state, task, mode, mode === 'ollama' ? options.model : null,
        mode === reworkMode ? { requirementRevision: task.revision } : undefined);
      break;
    }
    case 'run.approve': {
      const run = checkRun(state, data, 'awaiting_approval');
      if (run.mode === reworkMode && (actor.name !== 'owner' || !options.syntheticRework)) {
        fail(409, '仅负责人可批准已启用的合成自动退修试点。');
      }
      if (state.runs.filter((item) => item.status === 'queued').length >= 10) fail(409, '队列已满。');
      run.status = 'queued';
      run.approvedAt = now();
      result = run;
      break;
    }
    case 'run.claim': {
      const run = checkRun(state, data, 'queued');
      if (run.mode === reworkMode && !options.syntheticRework) fail(409, '未启用合成自动退修试点。');
      if (state.runs.some((item) => item.status === 'running')) fail(409, '已有运行占用执行槽。');
      if (run.mode === 'ollama' && state.runs.some((item) => item.capacityUnconfirmed)) fail(409, '需要先核对本机模型已空闲。');
      if (Date.now() - Date.parse(run.approvedAt) > 10 * 60_000) {
        run.status = 'expired';
        run.reason = '领取前审批已过期。';
      } else {
        run.status = 'running';
        run.attemptToken = randomUUID();
      }
      result = run;
      break;
    }
    case 'run.step': {
      const run = checkRun(state, data);
      const role = run.steps.length === 0 ? 'builder' : run.steps.length === 1 ? 'reviewer' : null;
      if (role !== data.role || !role || !data.output || Buffer.byteLength(JSON.stringify(data.output)) > 32_768) fail(409, '步骤顺序或输出无效。');
      run.steps.push({ role, output: data.output, createdAt: now() });
      result = run;
      break;
    }
    case 'run.finish': {
      const run = checkRun(state, data);
      if (run.steps.length !== 2) fail(409, '需要完成两个角色。');
      const [{ output: builder }, { output: reviewer }] = run.steps;
      const pilot = run.mode === reworkMode;
      const task = findRow(state.tasks, run.taskId);
      if (pilot) {
        const fixed = artifact(builder.artifact);
        if (!options.syntheticRework || !isReworkFixture(task) || !fixed?.content ||
          digest(reviewer) !== digest(reviewReworkFixture(fixed))) {
          fail(409, '固定复查回执与当前合成候选不匹配。');
        }
        assertLatestHandoff(state, task, run.handoffId);
      }
      const source = run.mode === 'ollama' ? 'local_agent_claim' : 'fixture_agent_claim';
      const report = submitDelivery(state, { handoffId: run.handoffId, projectId: run.projectId, taskId: run.taskId,
        revision: run.revision, inputDigest: run.handoffDigest, reportId: run.id,
        summary: `${pilot ? '合成自动退修' : run.mode === 'fixture' ? '模拟编排' : '本机模型'}\n${builder.summary}\n审查意见：${reviewer.summary}`.slice(0, 4000), artifact: builder.artifact },
      { name: source, id: run.id, reportId: run.id });
      run.status = 'succeeded';
      run.deliveryId = report.id;
      delete run.attemptToken;
      if (pilot) finishSyntheticRework(state, run, task, report, reviewer);
      result = run;
      break;
    }
    case 'run.fail': {
      const run = checkRun(state, data);
      run.status = data.uncertain ? 'interrupted' : 'failed';
      run.reason = text(data.reason, '失败原因', 500);
      if (data.uncertain) run.capacityUnconfirmed = true;
      delete run.attemptToken;
      result = run;
      break;
    }
    case 'run.cancel': {
      const run = findRow(state.runs, data.id);
      if (!activeRuns.has(run.status)) fail(409, '运行已结束。');
      if (run.status === 'running' && run.mode === 'ollama') run.capacityUnconfirmed = true;
      run.status = 'cancelled';
      run.reason = 'Owner 取消了运行。';
      delete run.attemptToken;
      result = run;
      break;
    }
    case 'run.resume': {
      if (data.providerChecked !== true) fail(400, '请先核对本机模型已空闲。');
      const run = findRow(state.runs, data.id);
      delete run.capacityUnconfirmed;
      result = run;
      break;
    }
    default: {
      if (action.startsWith('codex.')) {
        result = manageCodexRun(state, action, data, actor, {
          fail, findRow, record, assertCurrent, assertDependencies: assertTaskDependencies, assertHandoffDependencies,
          createHandoff, createGrant, createCandidate, latestTaskHandoff, assertWorkBoundary, evaluate, refreshCandidateGate,
        }, options);
      } else if (action.startsWith('onboarding.')) {
        if (actor.name !== 'owner') fail(404, '操作不可用。');
        result = handleOnboarding(state, action, data, {
          apply: (name, payload) => applyAction(state, name, payload, actor, options),
          applyExample: (name, payload) => applyAction(state, name, payload, { name: 'onboarding_example' }, options),
        });
      } else {
        result = handlePlanning(state, action, data) ?? handleFeature(state, action, data) ??
          handleDiscovery(state, action, data) ?? handleLifecycle(state, action, data);
      }
    }
  }
  if (result === undefined) fail(404, '操作不可用。');
  if (action === 'engagement.change') staleRuns(state, data.affectedTaskIds);
  closeInvalidDiagnosisRounds(state, now);
  if (!result.duplicate && action !== 'codex.step') {
    state.audit.push(record({ action, actor: actor.name, actorId: actor.id ?? null, target: result.id ?? result.run?.id ?? result.correction?.id ?? result.projectId ?? null }));
  }
  return result;
}

export function safeState(state, modelEnabled, codexEnabled = false, intakeConfig, diagnosisTask) {
  const releaseSummary = currentReleaseObservations(state.releases);
  const workflow = buildWorkflow(state, releaseSummary, diagnosisTask);
  const replaceable = new Set(workflow.tasks.map((item) => item.replaceableRunId).filter(Boolean));
  const { intakeRequests, intakeDispatches, intakeReceipts, diagnosisRounds, ...workspace } = state;
  return { ...workspace, modelEnabled, codexEnabled, releaseSummary, workflow,
    ...(diagnosisTask !== undefined && { directionReports: state.directionReports.filter(item => !item.diagnosis) }),
    ...(intakeConfig && { intake: projectIntakeView(state, intakeConfig) }),
    engagements: state.engagements.map((item) => ({ ...item, summary: summarizeEngagement(item) })),
    grants: state.grants.map(({ tokenHash, ...item }) => item),
    codexRuns: state.codexRuns.map(({ grantId, pid, jobName, processStartedAt, plan, ...item }) =>
      ({ ...item, replaceable: replaceable.has(item.id) })),
    runs: state.runs.map(({ attemptToken, ...item }) => item) };
}
