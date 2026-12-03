import { assertHandoffDependencies, assertTaskDependencies } from './planning.mjs';
import { assertActiveHandoff, currentHandoffEpoch } from './project-management.mjs';
import { evaluateEvidence } from './project-checks.mjs';
import { workBoundary, workBoundaryIssue } from './work-boundaries.mjs';

const outcomes = new Set(['investigating', 'blocked', 'resolved']);
const evidenceKinds = new Set(['read', 'delivery', 'check']);
const readAction = 'handoff.diagnosis_read';
const settled = new Set(['inbox', 'accepted', 'needs_changes']);
const evidenceKey = ({ kind, id }) => `${kind}:${id}`;
const validId = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
const validTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const objectWithFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));

function sameHandoff(round, handoff) {
  return Boolean(handoff) && handoff.id === round.handoffId && handoff.projectId === round.projectId && handoff.taskId === round.taskId &&
    handoff.revision === round.revision && handoff.inputDigest === round.inputDigest &&
    (handoff.handoffEpoch ?? 0) === round.handoffEpoch;
}

function latestHandoff(state, task) {
  return state.handoffs.findLast(item => item.taskId === task.id && item.revision === task.revision && currentHandoffEpoch(task, item));
}

function isEligible(state, task, handoff) {
  if (!handoff || task.scopeHold || settled.has(task.status) || workBoundaryIssue(workBoundary(state, task), handoff)) return false;
  try {
    assertActiveHandoff(state, task, handoff);
    assertTaskDependencies(state, task);
    assertHandoffDependencies(state, task, handoff);
    return true;
  } catch (error) {
    if (error.statusCode === 409) return false;
    throw error;
  }
}

export function activeDiagnosisRound(state, task, handoff = latestHandoff(state, task)) {
  const round = state.diagnosisRounds?.findLast(item => item.taskId === task.id && !item.closedAt);
  return round && sameHandoff(round, handoff) && isEligible(state, task, handoff) ? round : null;
}

export function closeInvalidDiagnosisRounds(state, now) {
  for (const round of state.diagnosisRounds ?? []) {
    if (round.closedAt) continue;
    const task = state.tasks.find(item => item.id === round.taskId);
    const handoff = task && latestHandoff(state, task);
    if (!sameHandoff(round, handoff) || !isEligible(state, task, handoff)) round.closedAt = now();
  }
}

export function setDiagnosisRound(state, task, handoff, { expectedRoundId, enabled }, { fail, record, now }) {
  const active = activeDiagnosisRound(state, task, handoff);
  if ((active?.id ?? null) !== expectedRoundId) fail(409, '深度排查状态已更新，请刷新后重试。', 'diagnosis_round_stale');
  if (enabled === Boolean(active)) return { id: active?.id ?? null, active: enabled, duplicate: true };
  if (enabled) {
    if (!isEligible(state, task, handoff)) fail(409, '当前任务或交接无法开启深度排查。', 'diagnosis_round_stale');
    const round = record({ projectId: task.projectId, taskId: task.id, handoffId: handoff.id, revision: handoff.revision,
      inputDigest: handoff.inputDigest, handoffEpoch: handoff.handoffEpoch ?? 0, closedAt: null });
    (state.diagnosisRounds ??= []).push(round);
    return { id: round.id, active: true };
  }
  active.closedAt = now();
  return { id: active.id, active: false };
}

export function recordDiagnosisRead(state, task, handoff, grant, record) {
  const round = activeDiagnosisRound(state, task, handoff);
  if (round && !state.audit.some(item => item.action === readAction && item.diagnosisRoundId === round.id && item.actorId === grant.id)) {
    state.audit.push(record({ action: readAction, actor: 'agent', actorId: grant.id, target: handoff.id, diagnosisRoundId: round.id }));
  }
}

function matchingHandoff(item, round) {
  return item.handoffId === round.handoffId && item.projectId === round.projectId && item.taskId === round.taskId &&
    item.revision === round.revision;
}

function evidenceForRound(state, round) {
  const received = state.deliveries.filter(item => matchingHandoff(item, round));
  const deliveryIds = new Set(received.map(item => item.id));
  const candidateIds = new Set(state.candidates.filter(item => deliveryIds.has(item.deliveryId) && item.projectId === round.projectId &&
    item.taskId === round.taskId && item.revision === round.revision).map(item => item.id));
  const evidence = (kind, item, status, source, scope) => ({ kind, id: item.id, createdAt: item.createdAt, status,
    source: typeof source === 'string' && source ? source : 'unknown', ...scope });
  return [
    ...state.audit.filter(item => item.action === readAction && item.actor === 'agent' && item.target === round.handoffId &&
      item.diagnosisRoundId === round.id).map(item => evidence('read', item, 'recorded', 'devhub')),
    ...received.map(item => evidence('delivery', item, item.status, item.source)),
    ...state.evidence.filter(item => candidateIds.has(item.candidateId) && ['pass', 'fail'].includes(item.result)).map(item =>
      evidence('check', item, item.result === 'pass' ? 'passed' : 'failed', item.source, { candidateId: item.candidateId })),
    ...state.codexRuns.filter(item => matchingHandoff(item, round) && (item.handoffEpoch ?? 0) === round.handoffEpoch).flatMap(run =>
      (run.checkResults ?? []).map(item => evidence('check', item, item.status, item.source, { runId: run.id }))),
  ].filter(item => validId(item.id) && validTime(item.createdAt) && typeof item.status === 'string' && item.status);
}

function withCheckRelevance(state, round, items) {
  if (!items.some(item => item.kind === 'check')) return items;
  const task = state.tasks.find(item => item.id === round.taskId);
  const current = task && !task.scopeHold && (!task.activity || task.activity === 'active') &&
    state.projects.find(item => item.id === round.projectId)?.activity !== 'archived' &&
    sameHandoff(round, latestHandoff(state, task));
  const candidate = current && state.candidates.find(item => item.id === task.currentCandidateId && item.revision === round.revision &&
    item.taskId === round.taskId && item.projectId === round.projectId &&
    state.deliveries.some(delivery => delivery.id === item.deliveryId && matchingHandoff(delivery, round)));
  const run = current && state.codexRuns.findLast(item => matchingHandoff(item, round) &&
    (item.handoffEpoch ?? 0) === round.handoffEpoch && (!candidate || item.candidateId === candidate.id));
  const checks = current ? candidate?.gate?.checks ?? evaluateEvidence(state, candidate || null, task).checks : [];
  return items.map(item => {
    if (item.kind !== 'check') return item;
    const applies = current && (item.candidateId ? item.candidateId === candidate?.id :
      item.runId === run?.id && run.checkResults?.some(check => check.id === item.id && check.attempt === run.attempt));
    const gateCheck = checks.find(check => check.evidenceId === item.id || check.receiptId === item.id);
    return { ...item, relevance: !applies ? 'historical' : gateCheck?.status === item.status ? 'current' : 'supplemental' };
  });
}

function validDiagnosis(value) {
  if (!objectWithFields(value, ['roundId', 'outcome', 'evidence']) || !validId(value.roundId) || !outcomes.has(value.outcome)) return false;
  const evidence = value.evidence === undefined ? [] : value.evidence;
  return Array.isArray(evidence) && evidence.length <= 12 && evidence.every(item =>
    objectWithFields(item, ['kind', 'id']) && evidenceKinds.has(item.kind) && validId(item.id)) &&
    new Set(evidence.map(evidenceKey)).size === evidence.length;
}

export function validateDiagnosisReport(state, task, handoff, value, fail) {
  if (!validDiagnosis(value)) fail(400, '深度排查回报或证据引用格式无效。');
  const round = activeDiagnosisRound(state, task, handoff);
  if (round?.id !== value.roundId) fail(409, '深度排查轮次已结束或更新，请重新读取当前轮次。', 'diagnosis_round_stale');
  const evidence = value.evidence ?? [];
  if (evidence.length) {
    const verified = new Set(evidenceForRound(state, round).map(evidenceKey));
    if (evidence.some(item => !verified.has(evidenceKey(item)))) {
      fail(409, '证据回执不属于这轮任务交接。', 'diagnosis_evidence_mismatch');
    }
  }
  return { roundId: value.roundId, outcome: value.outcome, evidence };
}

const emptyView = () => ({ active: false, reports: [], evidence: [], decisions: [] });

function roundView(state, round, liveHandoffId) {
  const { id, projectId, taskId, handoffId, revision, inputDigest, createdAt, closedAt } = round;
  const handoffReports = state.directionReports.filter(item => matchingHandoff(item, round)).reverse();
  const reports = handoffReports.filter(item => item.diagnosis?.roundId === id);
  const linked = new Set(reports.flatMap(item => item.diagnosis.evidence.map(evidenceKey)));
  const evidence = evidenceForRound(state, round).filter(item => !closedAt || item.kind === 'read' ||
    (item.createdAt >= createdAt && item.createdAt <= closedAt) || linked.has(evidenceKey(item)))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return {
    round: { id, projectId, taskId, handoffId, revision, inputDigest, openedAt: createdAt, closedAt },
    reports: reports.map(({ id, reportId, approach, reason, nextAction, assumptions, createdAt, diagnosis }) =>
      ({ id, reportId, approach, reason, nextAction, assumptions, createdAt, diagnosis })),
    evidence: withCheckRelevance(state, round, evidence),
    decisions: (closedAt ? reports : handoffReports).filter(item => item.decision).map(({ id, revision, decision, answer, createdAt }) =>
      ({ id, revision, ...decision, status: answer ? 'answered' : liveHandoffId === handoffId ? 'waiting' : 'closed',
        answer: answer ?? null, createdAt })),
  };
}

export function agentDiagnosisView(state, task, handoff) {
  const round = activeDiagnosisRound(state, task, handoff);
  if (!round) return emptyView();
  const view = roundView(state, round, handoff.id);
  view.decisions.sort((left, right) => Number(right.status === 'waiting') - Number(left.status === 'waiting'));
  const result = { ...emptyView(), active: true, round: view.round };
  let remainingBytes = 224 * 1024 - Buffer.byteLength(JSON.stringify(result));
  const itemBytes = item => Buffer.byteLength(JSON.stringify(item)) + 1;
  for (const decision of view.decisions.slice(0, 12)) {
    const bytes = itemBytes(decision);
    if (bytes > remainingBytes) break;
    result.decisions.push(decision);
    remainingBytes -= bytes;
  }
  const evidenceLimit = 36;
  const available = new Map(view.evidence.map(item => [evidenceKey(item), item]));
  const selected = new Set();
  for (const report of view.reports.slice(0, 12)) {
    const references = report.diagnosis.evidence.map(evidenceKey).filter(key => !selected.has(key));
    if (selected.size + references.length > evidenceLimit || references.some(key => !available.has(key))) break;
    const bytes = itemBytes(report) + references.reduce((total, key) => total + itemBytes(available.get(key)), 0);
    if (bytes > remainingBytes) break;
    result.reports.push(report);
    for (const key of references) selected.add(key);
    remainingBytes -= bytes;
  }
  for (const [key, item] of available) {
    if (selected.size >= evidenceLimit) break;
    if (selected.has(key)) continue;
    const bytes = itemBytes(item);
    if (bytes > remainingBytes) break;
    selected.add(key);
    remainingBytes -= bytes;
  }
  result.evidence = view.evidence.filter(item => selected.has(evidenceKey(item)));
  return result;
}

export function taskDiagnosisView(state, task, handoff) {
  const rounds = state.diagnosisRounds?.filter(item => item.taskId === task.id);
  if (!rounds?.length) return undefined;
  const active = activeDiagnosisRound(state, task, handoff);
  const liveHandoffId = isEligible(state, task, handoff) ? handoff.id : null;
  return {
    ...(active ? { active: true, ...roundView(state, active, liveHandoffId) } : emptyView()),
    history: rounds.filter(round => round !== active).reverse().map(round => roundView(state, round, liveHandoffId)),
  };
}

export function validateDiagnosisBackup(state, version, digest) {
  const bad = () => { throw new Error('备份中的深度排查轮次、方向报告或证据关联无效。'); };
  const rounds = new Map(state.diagnosisRounds.map(round => [round.id, round]));
  const handoffs = new Map(state.handoffs.map(handoff => [handoff.id, handoff]));
  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  const openTasks = new Set();
  for (const round of rounds.values()) {
    const task = tasks.get(round.taskId);
    if (version < 9 || !validId(round.id) || !sameHandoff(round, handoffs.get(round.handoffId)) ||
        task?.projectId !== round.projectId || !validTime(round.createdAt) ||
        (round.closedAt !== null && (!validTime(round.closedAt) || round.closedAt < round.createdAt))) bad();
    if (round.closedAt === null) {
      if (openTasks.has(task.id) || !sameHandoff(round, latestHandoff(state, task)) ||
          !isEligible(state, task, handoffs.get(round.handoffId))) bad();
      openTasks.add(task.id);
    }
  }
  for (const item of state.audit.filter(item => item.action === readAction || item.diagnosisRoundId !== undefined)) {
    const round = rounds.get(item.diagnosisRoundId);
    if (!round || item.action !== readAction || item.actor !== 'agent' || !validId(item.actorId) || item.target !== round.handoffId ||
        !validTime(item.createdAt) || item.createdAt < round.createdAt || (round.closedAt && item.createdAt > round.closedAt)) bad();
  }
  const verified = new Map();
  for (const report of state.directionReports.filter(item => item.diagnosis !== undefined)) {
    const { diagnosis, approach, reason, nextAction, assumptions, decision } = report;
    if (!validDiagnosis(diagnosis)) bad();
    const round = rounds.get(diagnosis.roundId);
    if (!round || !matchingHandoff(report, round) || report.source !== 'agent' || !Array.isArray(diagnosis.evidence) ||
        !validTime(report.createdAt) || report.createdAt < round.createdAt || (round.closedAt && report.createdAt > round.closedAt) ||
        report.reportDigest !== digest({ approach, reason, nextAction, assumptions, ...(decision !== undefined && { decision }), diagnosis })) bad();
    if (!verified.has(round.id)) verified.set(round.id, new Set(evidenceForRound(state, round).map(evidenceKey)));
    if (diagnosis.evidence.some(item => !verified.get(round.id).has(evidenceKey(item)))) bad();
  }
}
