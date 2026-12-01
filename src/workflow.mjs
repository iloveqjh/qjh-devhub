import { buildPlanning } from './planning.mjs';
import { evaluateEvidence, managedCheckSource } from './project-checks.mjs';
import { canReplaceCodexRun } from './codex-jobs.mjs';
import { currentHandoffEpoch } from './project-management.mjs';
import { indexWorkBoundaries, workBoundary, workBoundaryIssue } from './work-boundaries.mjs';

const focusOrder = [
  'scope_hold', 'blocked', 'needs_changes', 'ready_for_review', 'missing_evidence', 'reported',
  'waiting', 'ready_to_handoff', 'draft', 'dependency_changed', 'dependency_wait', 'accepted',
];

function groupBy(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    const key = row[field];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function newestFirst(rows) {
  return rows.sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''));
}

function currentStage(task, facts) {
  if (task.scopeHold) return ['scope_hold', '任务范围已变更', '确认更新后的任务范围', 'confirm'];
  if (task.status === 'inbox') return ['draft', '待确认', '确认任务目标与验收条件', 'confirm'];
  if (facts.candidate?.status === 'accepted' && facts.gate?.status === 'ready') {
    return ['accepted', '已验收', '查看验收和发布记录', 'review'];
  }
  if (task.status === 'needs_changes') return ['needs_changes', '需要调整', '确认下一版要求或调整方向', 'confirm'];
  if (facts.gate?.status === 'blocked') return ['blocked', '验收检查有失败项', '查看失败项与证据', 'evidence'];
  if (facts.gate?.status === 'ready') return ['ready_for_review', '等你验收', '查看证据并作出验收决定', 'review'];
  if (facts.candidate) return ['missing_evidence', '待补验收证据', '核对缺少的验收证据', 'evidence'];
  if (facts.managedCheck?.nextAction === 'correct')
    return ['blocked', '受管检查未通过', '查看本次检查结果', 'managed'];
  if (facts.managedCheck?.nextAction === 'resume')
    return ['blocked', '受管检查未完成', '查看运行并复核恢复', 'managed'];
  if (facts.delivery) {
    const label = facts.delivery.source === 'agent' ? 'AI 交付已收到，待复查' : '交付已登记，待复查';
    return ['reported', label, facts.delivery.artifact ? '查看交付并登记候选' : '核对回传并补交产物', 'delivery'];
  }
  if (facts.latestDirection) return ['waiting', '已收到 AI 进展说明', '查看 AI 的做法和下一步', 'handoff'];
  if (facts.read) return ['waiting', 'AI 已读取交接', '查看交接并等待回传', 'handoff'];
  if (facts.handoff) return ['waiting', '已准备交接', '打开交接并核对授权', 'handoff'];
  return ['ready_to_handoff', '可以交给 AI', '准备交接', 'handoff'];
}

export function buildWorkflow(state, releaseSummary) {
  const handoffs = groupBy(state.handoffs, 'taskId');
  const codexRuns = groupBy(state.codexRuns, 'taskId');
  const deliveries = groupBy(state.deliveries, 'taskId');
  const directions = groupBy(state.directionReports ?? [], 'taskId');
  const corrections = groupBy(state.corrections ?? [], 'taskId');
  const evidence = groupBy(state.evidence, 'candidateId');
  const reads = groupBy(state.audit.filter((item) => item.action === 'handoff.read' && item.actor === 'agent'), 'target');
  const candidates = new Map(state.candidates.map((row) => [row.id, row]));
  const features = new Map((state.features ?? []).map((row) => [row.id, row]));
  const releases = groupBy(releaseSummary, 'projectId');
  const boundaries = indexWorkBoundaries(state);

  const tasks = state.tasks.map((task) => {
    const taskHandoffs = handoffs.get(task.id) ?? [];
    const taskDirections = directions.get(task.id) ?? [];
    const taskCorrections = corrections.get(task.id) ?? [];
    const taskDeliveries = deliveries.get(task.id) ?? [];
    const isCurrent = (row) => row.revision === task.revision;
    const openHandoffs = taskHandoffs.filter(row => isCurrent(row) && currentHandoffEpoch(task, row));
    const handoff = openHandoffs.at(-1);
    const delivery = taskDeliveries.findLast((row) => row.handoffId === handoff?.id);
    const latestDirection = taskDirections.findLast(row => row.handoffId === handoff?.id) ?? null;
    const latestCorrection = taskCorrections.findLast(isCurrent) ?? null;
    const taskCandidate = candidates.get(task.currentCandidateId);
    const replacedCandidate = taskCandidate?.status === 'pending' && handoff &&
      !taskDeliveries.some(row => row.id === taskCandidate.deliveryId && row.handoffId === handoff.id);
    const candidate = taskCandidate?.taskId === task.id && isCurrent(taskCandidate) && !task.scopeHold && !replacedCandidate ? taskCandidate : null;
    const gate = candidate?.gate ?? null;
    const showChecks = candidate || task.criterionRules?.some(({ source }) => source === managedCheckSource);
    const checks = !task.scopeHold && task.status !== 'inbox' && showChecks
      ? gate?.checks ?? evaluateEvidence(state, candidate, task).checks : [];
    const managedCheck = checks.find(({ source }) => source === managedCheckSource);
    const read = Boolean(handoff && reads.has(handoff.id));
    const [stage, label, nextLabel, nextTarget] = currentStage(task, {
      candidate, gate, delivery, handoff, latestDirection, read, managedCheck,
    });
    const acceptedHandoff = candidate?.status === 'accepted' && taskHandoffs.find(row =>
      taskDeliveries.some(delivery => delivery.id === candidate.deliveryId && delivery.handoffId === row.id));
    const boundaryIssue = workBoundaryIssue(workBoundary(state, task, boundaries), acceptedHandoff || handoff);
    const feature = features.get(task.featureId);
    const event = (kind, label, source, row, revision = row.revision) => ({
      kind, label, source, at: row.createdAt, refId: row.id, taskId: task.id, revision,
    });
    const observations = [
      ...taskHandoffs.map((row) => event('handoff', '已生成交接', 'devhub', row)),
      ...taskHandoffs.flatMap((row) => (reads.get(row.id) ?? [])
        .map((receipt) => event('handoff_read', 'AI 已读取交接', 'devhub', receipt, row.revision))),
      ...taskDeliveries.map((row) => event('delivery', row.source === 'agent' ? '收到 AI 交付回传' : '已登记交付报告', 'devhub', row)),
      ...taskCorrections.map((row) => event('correction', '项目负责人调整了方向', 'owner', row)),
    ];
    if (candidate) {
      observations.push(event('candidate', `已登记候选 ${candidate.label}`, 'devhub', candidate));
      for (const row of evidence.get(candidate.id) ?? []) {
        observations.push(event('evidence', `${row.result === 'pass' ? '通过' : '失败'} · ${row.criterion}`, row.source, row, candidate.revision));
      }
      for (const row of candidate.decisions) {
        observations.push(event('decision', row.decision === 'accept' ? '项目负责人已验收' : '项目负责人已退回', 'owner', row));
      }
    }
    const recent = newestFirst([
      ...observations,
      ...taskDirections.map((row) => event('direction', '收到 AI 的做法说明', 'agent', row)),
    ]).slice(0, 12);
    return {
      taskId: task.id, projectId: task.projectId, revision: task.revision, stage, label, nextLabel, nextTarget,
      activity: task.activity ?? 'active',
      ...(boundaryIssue && { boundaryIssue }),
      featureIds: feature?.projectId === task.projectId ? [feature.id] : [],
      handoffId: handoff?.id ?? null, handoffRead: read, deliveryId: delivery?.id ?? null, candidateId: candidate?.id ?? null,
      gate, checks, latestDirection: task.scopeHold ? null : latestDirection, latestCorrection,
      observations: newestFirst(observations.filter(isCurrent)).slice(0, 12), recent,
    };
  });

  const planning = buildPlanning(state, tasks, boundaries);
  const byTaskId = new Map(tasks.map((task) => [task.taskId, task]));
  for (const [taskId, entry] of planning.tasks) {
    const task = byTaskId.get(taskId);
    Object.assign(task, { dependsOn: entry.dependsOn, unmetDependencyIds: entry.unmetDependencyIds,
      planningRequired: entry.required, dependencyReady: entry.ready });
    const run = codexRuns.get(taskId)?.findLast((item) => item.revision === task.revision);
    if (entry.ready && !['scope_hold', 'draft', 'needs_changes', 'accepted'].includes(task.stage) && run &&
        canReplaceCodexRun(state, run)) {
      task.replaceableRunId = run.id;
    }
    if (entry.stage === 'dependency_wait') Object.assign(task, {
      stage: 'dependency_wait', label: '等待前置任务验收', nextLabel: '查看尚未验收的前置任务', nextTarget: 'dependencies',
    });
    if (entry.stage === 'dependency_changed' && task.replaceableRunId) Object.assign(task, {
      stage: 'ready_to_handoff', label: '可以重新启动', nextLabel: '用当前前置结果启动任务', nextTarget: 'handoff',
    });
    else if (entry.stage === 'dependency_changed') Object.assign(task, {
      stage: 'dependency_changed', label: '前置验收已更新', nextLabel: '确认新修订并重新交接', nextTarget: 'confirm',
    });
  }

  const tasksByProject = groupBy(tasks, 'projectId');
  const projects = state.projects.map((project) => {
    const projectTasks = (tasksByProject.get(project.id) ?? []).filter(task => task.activity === 'active');
    const plan = planning.projects.get(project.id);
    const scoped = plan?.milestones.flatMap((milestone) => milestone.tasks.map(({ taskId }) => byTaskId.get(taskId))).filter(task => task?.activity === 'active') ?? [];
    const requiredRemaining = scoped.filter((task) => task.planningRequired && task.stage !== 'accepted');
    const focusPool = requiredRemaining.length ? requiredRemaining : scoped.length ? scoped : projectTasks;
    const focus = focusPool.reduce((best, task) => !best ||
      focusOrder.indexOf(task.stage) < focusOrder.indexOf(best.stage) ? task : best, null);
    const publish = (releases.get(project.id) ?? []).reduce((latest, row) =>
      !latest || row.observedAt > latest.observedAt ? row : latest, null);
    return {
      projectId: project.id, goal: plan?.goal || project.description || null,
      acceptedCount: projectTasks.filter((task) => task.stage === 'accepted' && !task.boundaryIssue).length,
      confirmedCount: projectTasks.filter((task) => !['draft', 'scope_hold'].includes(task.stage)).length,
      readyCount: projectTasks.filter((task) => task.stage === 'ready_for_review').length,
      taskCount: projectTasks.length, inactiveCount: (tasksByProject.get(project.id)?.length ?? 0) - projectTasks.length,
      focusTaskId: project.activity === 'archived' ? null : focus?.taskId ?? null, latestRelease: publish,
      recent: newestFirst(projectTasks.flatMap((task) => task.recent)).slice(0, 6),
      ...(plan ? { planning: plan } : {}),
    };
  });
  return { projects, tasks };
}
