import { isDeepStrictEqual } from 'node:util';
import { digest } from './store.mjs';

export const managedCheckSource = 'local_codex_verifier';
export const managedCheckEnvironment = 'windows-mxc';
export const managedCheckId = 'managed-node-tests-v1';

function currentManagedCheck(state, task, candidate, criterion) {
  const rules = { criterion, source: managedCheckSource, environment: managedCheckEnvironment };
  const runs = state.codexRuns.filter((run) => run.taskId === task.id && run.projectId === task.projectId);
  const belongs = (run) => candidate ? run.candidateId === candidate.id : (run.handoffEpoch ?? 0) === (task.handoffEpoch ?? 0);
  const run = runs.findLast((item) => item.revision === task.revision && belongs(item));
  const check = run?.checkResults?.findLast((item) =>
    item.checkId === managedCheckId && item.runId === run.id && item.attempt === run.attempt &&
    item.source === managedCheckSource && item.environment === managedCheckEnvironment);
  const history = runs.some((item) => item.checkResults?.some((entry) => entry.checkId === managedCheckId &&
    (item !== run || entry.attempt !== run.attempt)));
  const result = { ...rules, ...(run && { runId: run.id }) };
  if (check && check.status !== 'passed' && run.status === 'failed') {
    return { ...result, status: check.status, reason: check.reason,
      nextAction: check.status === 'failed' || check.status === 'skipped' ? 'correct' : 'resume', receiptId: check.id };
  }
  if (check?.status === 'passed' && candidate && run.status === 'succeeded') {
    const delivery = state.deliveries.find((item) => item.id === candidate.deliveryId);
    const verification = run.verification;
    if (delivery && run.candidateId === candidate.id && run.deliveryId === delivery.id &&
        verification?.source === managedCheckSource && verification.runId === run.id && verification.deliveryId === delivery.id &&
        verification.commit === check.commit && isDeepStrictEqual(verification.tests, check.tests) &&
        delivery.handoffId === run.handoffId && delivery.taskId === task.id && delivery.projectId === task.projectId &&
        delivery.revision === task.revision && delivery.artifact?.kind === 'git_commit' && delivery.artifact.commit === check.commit) {
      return { ...result, status: 'passed', reason: check.reason, receiptId: check.id };
    }
  }
  const canResume = ['failed', 'cancelled', 'interrupted'].includes(run?.status);
  const reason = canResume && run.reason ? run.reason :
    check?.status === 'passed' && !candidate ? '复跑已记录，等待核对当前提交与交付。' :
    run?.status === 'succeeded' || history ? '没有适用于当前候选和运行尝试的复跑结果。' :
    '等待 QJH DevHub 复跑已批准的检查。';
  return { ...result, status: history ? 'stale' : 'not_run', reason,
    ...(canResume && { nextAction: 'resume' }) };
}

export function evaluateEvidence(state, candidate, task, verifiedAttachmentIds) {
  const latest = new Map();
  const observations = new Set();
  const rules = new Map((task.criterionRules ?? []).map((rule) => [rule.criterion, rule]));
  const qualifies = (entry) => {
    const rule = rules.get(entry.criterion);
    return !rule || (entry.environment === rule.environment && entry.source === rule.source);
  };
  for (const entry of state.evidence) {
    if (!candidate || entry.candidateId !== candidate.id) continue;
    // Keep the digest for existing decisions. New supplementary records cannot replace its original inputs.
    if (entry.observationOnly && !qualifies(entry)) {
      observations.add(entry.criterion);
      continue;
    }
    latest.set(JSON.stringify([entry.criterion, entry.environment, entry.source]), entry);
  }
  const effective = [...latest.values()];
  const eligible = effective.filter(qualifies);
  const eligibleIds = new Set(eligible.map((entry) => entry.id));
  const attachments = (state.attachments ?? []).filter((file) => eligibleIds.has(file.evidenceId));
  const historicalCandidates = new Set(state.candidates.filter((entry) =>
    entry.taskId === task.id && entry.projectId === task.projectId && entry.id !== candidate?.id).map((entry) => entry.id));
  const checks = task.criteria.map((criterion) => {
    const rule = rules.get(criterion);
    if (rule?.source === managedCheckSource) return currentManagedCheck(state, task, candidate, criterion);
    const entries = eligible.filter((entry) => entry.criterion === criterion);
    const filesFor = (entry) => attachments.filter((file) => file.evidenceId === entry.id);
    const failure = entries.findLast((entry) => entry.result === 'fail');
    const pass = entries.findLast((entry) => {
      const files = filesFor(entry);
      return entry.result === 'pass' && (!rule?.requiresAttachment || files.length > 0) &&
        (!verifiedAttachmentIds || files.every((file) => verifiedAttachmentIds.has(file.id)));
    });
    const entry = failure ?? pass ?? entries.at(-1);
    const base = { criterion, source: rule?.source ?? entry?.source ?? '', environment: rule?.environment ?? entry?.environment ?? '',
      ...(entry && { evidenceId: entry.id }) };
    if (failure) return { ...base, status: 'failed', reason: failure.notes, nextAction: rule?.source === 'local_check' ? 'correct' : 'evidence' };
    if (pass) return { ...base, status: 'passed', reason: pass.notes };
    const files = entry ? filesFor(entry) : [];
    const historical = state.evidence.some((item) => item.criterion === criterion && historicalCandidates.has(item.candidateId));
    const mismatched = observations.has(criterion) || effective.some((item) => item.criterion === criterion);
    const invalidFile = verifiedAttachmentIds && files.some((file) => !verifiedAttachmentIds.has(file.id));
    const reason = invalidFile ? '证据附件缺失或校验失败，请重新核对并提供有效附件。' :
      entry && rule?.requiresAttachment ? '已记录观察，尚缺所需附件。' :
      mismatched ? '已有记录的来源或环境不符合当前要求。' :
      historical ? '目前只有旧候选的结果，请按当前版本重新核对。' : '尚未取得本次检查证据。';
    return { ...base, status: historical && !entry && !mismatched ? 'stale' : 'not_run', reason,
      nextAction: invalidFile || (entry && rule?.requiresAttachment) ? 'verify' :
        rule?.source === 'local_check' ? 'verify' : 'evidence' };
  });
  const blocked = checks.filter((item) => item.status === 'failed').map((item) => item.criterion);
  const missing = checks.filter((item) => !['passed', 'failed'].includes(item.status)).map((item) => item.criterion);
  const ids = [...effective.map((entry) => entry.id), ...attachments.map((entry) => entry.sha256 + entry.id)].sort();
  const managed = checks.filter((item) => item.source === managedCheckSource);
  return {
    status: blocked.length ? 'blocked' : missing.length || !checks.length ? 'insufficient' : 'ready',
    blocked, missing, checks,
    digest: managed.length ? digest({ candidate: candidate?.digest ?? null, revision: task.revision,
      rules: task.criterionRules, ids, technical: managed.map(({ criterion, status, receiptId }) => [criterion, status, receiptId ?? null]) }) :
      digest(ids),
  };
}

export function projectWorkflowChecks(state, candidate, task, handoff) {
  const { checks } = evaluateEvidence(state, candidate, task);
  if (candidate || !handoff) return checks;
  return checks.map((check) => {
    if (check.source !== managedCheckSource || !check.receiptId) return check;
    const run = state.codexRuns.find((item) => item.id === check.runId);
    if (!run || run.handoffId === handoff.id) return check;
    const { receiptId, ...historical } = check;
    return { ...historical, handoffId: run.handoffId, status: 'stale', reason: '这条受管检查来自旧交接，当前交接尚无对应结果。' };
  });
}

export async function verifyPrerequisiteFiles(state, references, verifyFiles) {
  const filesByCandidate = new Map();
  for (const { taskId, candidateId } of references ?? []) {
    if (!candidateId) continue;
    const task = state.tasks.find((item) => item.id === taskId);
    const candidate = state.candidates.find((item) => item.id === candidateId && item.taskId === taskId);
    let files;
    if (task?.status === 'accepted' && !task.scopeHold && candidate?.status === 'accepted' &&
        task.currentCandidateId === candidate.id && task.revision === candidate.revision && verifyFiles) {
      files = await verifyFiles(state, candidate.id);
      const gate = evaluateEvidence(state, candidate, task, files);
      if (gate.status === 'ready' && gate.digest === candidate.gate?.digest) filesByCandidate.set(candidate.id, files);
    }
    if (!filesByCandidate.has(candidateId)) {
      throw Object.assign(new Error('上游验收的当前证据无法复核，请检查附件或重新验收。'), { statusCode: 409 });
    }
  }
  return filesByCandidate;
}
