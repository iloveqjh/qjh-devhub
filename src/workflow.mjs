import { buildPlanning } from './planning.mjs';
import { managedCheckSource, projectWorkflowChecks } from './project-checks.mjs';
import { canReplaceCodexRun } from './codex-jobs.mjs';
import { currentHandoffEpoch } from './project-management.mjs';
import { intakeAcceptance } from './intake.mjs';
import { indexWorkBoundaries, workBoundary, workBoundaryIssue } from './work-boundaries.mjs';
import { taskDiagnosisView } from './diagnosis.mjs';

const focusOrder = [
  'owner_decision', 'scope_hold', 'blocked', 'needs_changes', 'ready_for_review', 'missing_evidence', 'reported',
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
  if (facts.ownerDecision) return ['owner_decision', '需要你决定', '回答 AI 的问题', 'owner_decision'];
  if (facts.gate?.status === 'blocked') return ['blocked', '验收检查有失败项', '查看失败项与证据', 'evidence'];
  if (facts.gate?.status === 'ready' && facts.intakeReady === false) {
    return ['waiting', '等待主控确认复查结果', '查看独立复查记录', 'evidence'];
  }
  if (facts.gate?.status === 'ready') return ['ready_for_review', '等你验收', '查看证据并作出验收决定', 'review'];
  if (facts.candidate) return ['missing_evidence', '待补验收证据', '核对缺少的验收证据', 'evidence'];
  if (facts.managedCheck?.handoffId && facts.managedCheck.handoffId !== facts.handoff?.id)
    return ['blocked', '旧交接的受管运行待处理', '查看旧运行', 'managed'];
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

export function buildWorkflow(state, releaseSummary, diagnosisTask) {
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
    const currentDirections = handoff ? taskDirections.filter(row => row.handoffId === handoff.id) : [];
    const latestDirection = currentDirections.findLast(row => !row.diagnosis) ?? null;
    const decision = currentDirections.findLast(row => row.decision && !row.answer);
    const ownerDecision = decision && { id: decision.id, ...decision.decision, createdAt: decision.createdAt };
    const latestCorrection = taskCorrections.findLast(isCurrent) ?? null;
    const taskCandidate = candidates.get(task.currentCandidateId);
    const replacedCandidate = taskCandidate?.status === 'pending' && handoff &&
      !taskDeliveries.some(row => row.id === taskCandidate.deliveryId && row.handoffId === handoff.id);
    const candidate = taskCandidate?.taskId === task.id && isCurrent(taskCandidate) && !task.scopeHold && !replacedCandidate ? taskCandidate : null;
    const gate = candidate?.gate ?? null;
    const showChecks = candidate || task.criterionRules?.some(({ source }) => source === managedCheckSource);
    const checks = !task.scopeHold && task.status !== 'inbox' && showChecks
      ? gate?.checks ?? projectWorkflowChecks(state, candidate, task, handoff) : [];
    const managedCheck = checks.find(({ source }) => source === managedCheckSource);
    const read = Boolean(handoff && reads.has(handoff.id));
    const intakeReady = intakeAcceptance(state, task, candidate?.id);
    const [stage, label, nextLabel, nextTarget] = currentStage(task, {
      candidate, gate, delivery, handoff, latestDirection, read, managedCheck, ownerDecision, intakeReady,
    });
    const acceptedHandoff = candidate?.status === 'accepted' && taskHandoffs.find(row =>
      taskDeliveries.some(delivery => delivery.id === candidate.deliveryId && delivery.handoffId === row.id));
    const boundaryIssue = workBoundaryIssue(workBoundary(state, task, boundaries), acceptedHandoff || handoff);
    const diagnosis = (diagnosisTask === undefined || diagnosisTask === task.id) ? taskDiagnosisView(state, task, handoff) : undefined;
    const feature = features.get(task.featureId);
    const event = (kind, label, source, row, handoffId = row.handoffId, revision = row.revision) => ({
      kind, label, source, at: row.createdAt, refId: row.id, taskId: task.id, revision,
      ...(handoffId && { handoffId }),
    });
    const observations = [
      ...taskHandoffs.map((row) => event('handoff', '已生成交接', 'devhub', row, row.id)),
      ...taskHandoffs.flatMap((row) => (reads.get(row.id) ?? [])
        .map((receipt) => event('handoff_read', 'AI 已读取交接', 'devhub', receipt, row.id, row.revision))),
      ...taskDeliveries.map((row) => event('delivery', row.source === 'agent' ? '收到 AI 交付回传' : '已登记交付报告', 'devhub', row)),
      ...taskCorrections.map((row) => event('correction', '项目负责人调整了方向', 'owner', row)),
      ...taskDirections.filter(row => row.decision).flatMap(row => [
        event('owner_question', 'AI 提出需要你决定的问题', 'agent', row),
        ...(row.answer ? [{ ...event('owner_answer', '负责人已答复', 'owner', row), at: row.answer.at }] : []),
      ]),
    ];
    if (candidate) {
      const reportId = taskDeliveries.find(row => row.id === candidate.deliveryId)?.reportId;
      const label = typeof reportId === 'string' && reportId.startsWith('file-')
        ? '已登记成品文件' : `已登记交付版本 ${candidate.label}`;
      observations.push(event('candidate', label, 'devhub', candidate));
      for (const row of evidence.get(candidate.id) ?? []) {
        const rule = task.criterionRules?.find(item => item.criterion === row.criterion);
        const supplemental = row.observationOnly || (rule && (rule.environment !== row.environment || rule.source !== row.source));
        const label = supplemental ? `补充观察 · ${row.environment}` : `${row.result === 'pass' ? '通过' : '失败'} · ${row.criterion}`;
        observations.push(event('evidence', label, row.source, row, undefined, candidate.revision));
      }
      for (const row of candidate.decisions) {
        observations.push(event('decision', row.decision === 'accept' ? '项目负责人已验收' : '项目负责人已退回', 'owner', row));
      }
    }
    const isCurrentEvent = row => isCurrent(row) && (!row.handoffId || row.handoffId === handoff?.id);
    const currentObservations = newestFirst(observations.filter(isCurrentEvent)).slice(0, 12);
    const recent = newestFirst([...observations, ...taskDirections.filter(row => !row.diagnosis)
      .map(row => event('direction', '收到 AI 的做法说明', 'agent', row))]).slice(0, 12);
    return {
      taskId: task.id, projectId: task.projectId, revision: task.revision, stage, label, nextLabel, nextTarget,
      activity: task.activity ?? 'active',
      ...(boundaryIssue && { boundaryIssue }),
      ...(diagnosis && { diagnosis }),
      featureIds: feature?.projectId === task.projectId ? [feature.id] : [],
      handoffId: handoff?.id ?? null, handoffRead: read, deliveryId: delivery?.id ?? null, candidateId: candidate?.id ?? null,
      gate, checks, latestDirection: task.scopeHold ? null : latestDirection, latestCorrection,
      ...(intakeReady !== null && { intakeAcceptance: intakeReady }),
      ownerDecision: stage === 'owner_decision' && !boundaryIssue ? ownerDecision : null,
      observations: currentObservations, recent,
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
    if (task.stage !== 'owner_decision') task.ownerDecision = null;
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
      recent: newestFirst(projectTasks.flatMap(task => task.recent.filter(event => event.revision === task.revision &&
        (!event.handoffId || event.handoffId === task.handoffId)))).slice(0, 6),
      ...(plan ? { planning: plan } : {}),
    };
  });
  return { projects, tasks };
}
