import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { record, reject, text } from './lifecycle.mjs';
import { assertActiveTask, assertActiveProject } from './project-management.mjs';
import { indexWorkBoundaries, workBoundary, workBoundaryIssue } from './work-boundaries.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const commit = /^(?:[\da-f]{40}|[\da-f]{64})$/i;
const planFields = ['goal', 'inScope', 'outOfScope', 'milestones'];

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    reject(400, `${label}包含不支持的字段或格式。`);
  }
  return value;
}

function array(value, limit, label) {
  if (!Array.isArray(value) || value.length > limit) reject(400, `${label}最多可填写 ${limit} 项。`);
  return value;
}

function id(value, label) {
  if (typeof value !== 'string' || !uuid.test(value)) reject(400, `${label}编号无效。`);
  return value.toLowerCase();
}

function checkAcyclic(tasks) {
  const visiting = new Set();
  const finished = new Set();
  function visit(taskId) {
    if (finished.has(taskId)) return;
    if (visiting.has(taskId)) reject(400, '任务依赖形成了循环，请移除其中一项依赖。');
    visiting.add(taskId);
    for (const dependency of tasks.get(taskId).dependsOn) visit(dependency);
    visiting.delete(taskId);
    finished.add(taskId);
  }
  for (const taskId of tasks.keys()) visit(taskId);
}

function planContent(input, projectTasks, { stored = false } = {}) {
  const entries = new Map();
  const milestoneIds = new Set();
  const milestones = array(input.milestones, 50, '里程碑').map((value) => {
    const entry = object(value, ['id', 'title', 'outcome', 'tasks'], '里程碑');
    const milestoneId = entry.id === undefined && !stored ? randomUUID() : id(entry.id, '里程碑');
    if (milestoneIds.has(milestoneId)) reject(400, '计划包含重复的里程碑编号。');
    milestoneIds.add(milestoneId);
    const tasks = array(entry.tasks, 300, '里程碑任务').map((value) => {
      const item = object(value, ['taskId', 'required', 'dependsOn'], '计划任务');
      const taskId = id(item.taskId, '任务');
      if (!projectTasks.has(taskId)) reject(404, '找不到同项目的计划任务。');
      if (entries.has(taskId)) reject(400, '同一任务只能纳入一个里程碑。');
      if ((stored || item.required !== undefined) && typeof item.required !== 'boolean') reject(400, '必需任务标记无效。');
      const dependsOn = array(!stored && item.dependsOn === undefined ? [] : item.dependsOn, 30, '前置任务')
        .map((dependency) => id(dependency, '前置任务'));
      if (new Set(dependsOn).size !== dependsOn.length) reject(400, '计划包含重复的前置任务。');
      const result = { taskId, required: item.required ?? true, dependsOn };
      entries.set(taskId, result);
      return result;
    });
    return { id: milestoneId, title: text(entry.title, '里程碑名称', { limit: 120 }),
      outcome: text(entry.outcome, '里程碑成果', { limit: 1000, required: false }), tasks };
  });
  if (entries.size > 500) reject(400, '一个计划最多纳入 500 项任务。');
  for (const entry of entries.values()) for (const dependency of entry.dependsOn) {
    if (!entries.has(dependency)) reject(400, '前置任务必须纳入同一项目计划。');
    if (entry.required && !entries.get(dependency).required) reject(400, '必需任务的前置任务也应标记为必需。');
  }
  checkAcyclic(entries);
  return {
    goal: text(input.goal, '项目目标', { limit: 400 }),
    inScope: text(input.inScope, '本版范围', { limit: 2200, required: false }),
    outOfScope: text(input.outOfScope, '本版不做的事项', { limit: 1600, required: false }),
    milestones,
  };
}

function projectTasks(state, projectId) {
  return new Set(state.tasks.filter((task) => task.projectId === projectId).map((task) => task.id));
}

export function handlePlanning(state, action, input) {
  if (action !== 'project.plan.save' && action !== 'project.plan.approve') return undefined;
  const saving = action === 'project.plan.save';
  const fields = ['projectId', 'expectedRevision'];
  object(input, saving ? [...fields, ...planFields] : fields, '项目计划');
  const project = record(state.projects, input.projectId, '项目');
  assertActiveProject(project);
  const planning = project.planning ?? { active: null, draft: null, history: [] };
  const revision = planning.draft?.revision ?? planning.active?.revision ?? 0;
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) reject(400, '缺少有效的项目计划修订号。');
  if (input.expectedRevision !== revision) reject(409, '项目计划已更新，请刷新后再提交。');
  if (saving) {
    const content = planContent(input, projectTasks(state, project.id));
    planning.draft = { ...content, revision: revision + 1, createdAt: new Date().toISOString() };
  } else {
    if (!planning.draft) reject(409, '没有待确认的项目计划。');
    text(planning.draft.inScope, '本版范围', { limit: 2200 });
    planContent(planning.draft, projectTasks(state, project.id), { stored: true });
    if (planning.active) planning.history.push(planning.active);
    planning.active = { ...planning.draft, approvedAt: new Date().toISOString() };
    planning.draft = null;
  }
  project.planning = planning;
  return project;
}

function planTasks(plan) {
  return plan.milestones.flatMap((milestone) => milestone.tasks);
}

function dependencyStatus(plan, hasAcceptance) {
  const tasks = new Map(planTasks(plan).map((item) => [item.taskId, item]));
  const memo = new Map();
  function get(taskId) {
    if (!memo.has(taskId)) {
      const task = tasks.get(taskId);
      const unmetDependencyIds = task.dependsOn.filter((dependency) => !get(dependency).accepted);
      const ready = unmetDependencyIds.length === 0;
      memo.set(taskId, { ...task, unmetDependencyIds, ready, accepted: ready && hasAcceptance(taskId) });
    }
    return memo.get(taskId);
  }
  return { has: tasks.has.bind(tasks), get };
}

function currentCandidate(state, task) {
  if (task?.status !== 'accepted' || task.scopeHold) return null;
  return state.candidates.find((candidate) => candidate.id === task.currentCandidateId && candidate.taskId === task.id &&
    candidate.projectId === task.projectId && candidate.revision === task.revision && candidate.status === 'accepted' && candidate.gate?.status === 'ready') ?? null;
}

function dependenciesFor(state, task) {
  const plan = state.projects.find((project) => project.id === task.projectId)?.planning?.active;
  return plan?.milestones.flatMap((milestone) => milestone.tasks).find((entry) => entry.taskId === task.id)?.dependsOn ?? [];
}

function dependencyCandidates(state, task) {
  return dependenciesFor(state, task).map((taskId) => {
    const dependency = state.tasks.find((entry) => entry.id === taskId && entry.projectId === task.projectId);
    return { taskId, candidateId: currentCandidate(state, dependency)?.id ?? null };
  }).sort((left, right) => left.taskId.localeCompare(right.taskId));
}

export function assertHandoffDependencies(state, task, handoff) {
  if (!handoffDependenciesMatch(state, task, handoff)) reject(409, '前置验收与原交接不一致，请确认新修订并重新交接。');
}

function handoffDependenciesMatch(state, task, handoff) {
  return isDeepStrictEqual(dependencyCandidates(state, task), handoff.planningContext?.dependencyCandidates ?? []);
}

function candidateUsesCurrentDependencies(state, task, candidate, boundaries) {
  const delivery = state.deliveries.find((item) => item.id === candidate.deliveryId);
  const handoff = state.handoffs.find((item) => item.id === delivery?.handoffId);
  return Boolean(handoff && handoffDependenciesMatch(state, task, handoff) &&
    !workBoundaryIssue(workBoundary(state, task, boundaries), handoff));
}

function eligibleAcceptance(state, task, boundaries) {
  const candidate = currentCandidate(state, task);
  return Boolean(candidate && candidateUsesCurrentDependencies(state, task, candidate, boundaries));
}

export function assertTaskDependencies(state, task) {
  assertActiveTask(state, task);
  const plan = state.projects.find((project) => project.id === task.projectId)?.planning?.active;
  if (!plan || !planTasks(plan).some((item) => item.taskId === task.id && item.dependsOn.length)) return;
  const byId = new Map(state.tasks.filter((entry) => entry.projectId === task.projectId).map((entry) => [entry.id, entry]));
  const boundaries = indexWorkBoundaries(state);
  const dependencies = dependencyStatus(plan, (taskId) => eligibleAcceptance(state, byId.get(taskId), boundaries));
  if (!dependencies.get(task.id).ready) reject(409, '先验收本任务在当前项目计划中的前置任务。');
}

export function planningContext(state, task) {
  const plan = state.projects.find((project) => project.id === task.projectId)?.planning?.active;
  const milestone = plan?.milestones.find((entry) => entry.tasks.some(({ taskId }) => taskId === task.id));
  if (!milestone) return null;
  const dependencyTitles = [];
  const dependencyCommits = milestone.tasks.find(({ taskId }) => taskId === task.id).dependsOn.flatMap((taskId) => {
    const dependency = state.tasks.find((entry) => entry.id === taskId && entry.projectId === task.projectId);
    if (dependency && task.workKind === 'integration') dependencyTitles.push({ taskId, title: dependency.title });
    const candidate = currentCandidate(state, dependency);
    const delivery = candidate && state.deliveries.find((entry) => entry.id === candidate.deliveryId &&
      entry.taskId === taskId && entry.projectId === task.projectId && entry.revision === dependency.revision);
    const artifact = delivery?.artifact;
    return artifact?.kind === 'git_commit' && commit.test(artifact.commit) ? [{ taskId, commit: artifact.commit }] : [];
  });
  return { planRevision: plan.revision, goal: plan.goal, inScope: plan.inScope, outOfScope: plan.outOfScope,
    milestone: { id: milestone.id, title: milestone.title, outcome: milestone.outcome }, dependencyCommits,
    dependencyCandidates: dependencyCandidates(state, task), ...(dependencyTitles.length && { dependencyTitles }) };
}

export function buildPlanning(state, workflowTasks, boundaries) {
  const projects = new Map();
  const tasks = new Map();
  const byId = new Map(workflowTasks.map((task) => [task.taskId, task]));
  const sourceTasks = new Map(state.tasks.map((task) => [task.id, task]));
  const handoffs = new Map(state.handoffs.map((handoff) => [handoff.id, handoff]));
  for (const project of state.projects) {
    const plan = project.planning?.active;
    if (!plan) continue;
    const dependencies = dependencyStatus(plan, (taskId) => eligibleAcceptance(state, sourceTasks.get(taskId), boundaries));
    const milestones = plan.milestones.map((milestone) => {
      const entries = milestone.tasks.map(({ taskId }) => {
        const task = byId.get(taskId);
        const readiness = dependencies.get(taskId);
        let stage = readiness.ready || task.stage === 'scope_hold' ? task.stage : 'dependency_wait';
        const handoff = handoffs.get(task.handoffId);
        if (readiness.ready && handoff && !handoffDependenciesMatch(state, sourceTasks.get(taskId), handoff)) stage = 'dependency_changed';
        const projected = { ...readiness, stage, ...(task.activity && task.activity !== 'active' && { activity: task.activity }) };
        tasks.set(taskId, projected);
        return projected;
      });
      const required = entries.filter((task) => task.required);
      return { id: milestone.id, title: milestone.title, outcome: milestone.outcome, tasks: entries,
        requiredCount: required.length, acceptedCount: required.filter((task) => task.accepted).length };
    });
    projects.set(project.id, {
      revision: plan.revision, goal: plan.goal, inScope: plan.inScope, outOfScope: plan.outOfScope,
      approvedAt: plan.approvedAt, milestones,
      acceptedCount: milestones.reduce((count, item) => count + item.acceptedCount, 0),
      requiredCount: milestones.reduce((count, item) => count + item.requiredCount, 0),
      unplannedTaskIds: workflowTasks.filter((item) => item.projectId === project.id && !dependencies.has(item.taskId)).map((item) => item.taskId),
    });
  }
  return { projects, tasks };
}

function validTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function validatePlanning(state) {
  for (const project of state.projects) {
    if (project.planning === undefined) continue;
    const planning = object(project.planning, ['active', 'draft', 'history'], '项目计划记录');
    if (!Array.isArray(planning.history) || planning.active === undefined || planning.draft === undefined ||
        (planning.history.length && !planning.active) || (!planning.active && !planning.draft)) reject(400, '无效的项目计划审批记录。');
    const entries = [...planning.history, ...(planning.active === null ? [] : [planning.active])];
    const eligible = projectTasks(state, project.id);
    let revision = 0;
    for (const [plan, approved] of [...entries.map((item) => [item, true]), ...(planning.draft === null ? [] : [[planning.draft, false]])]) {
      object(plan, [...planFields, 'revision', 'createdAt', ...(approved ? ['approvedAt'] : [])], '已保存计划');
      if (!Number.isSafeInteger(plan.revision) || plan.revision <= revision || !validTime(plan.createdAt) ||
          (approved && (!validTime(plan.approvedAt) || plan.approvedAt < plan.createdAt))) reject(400, '项目计划审批修订或时间无效。');
      const content = planContent(plan, eligible, { stored: true });
      if (approved && !content.inScope) reject(400, '已确认计划缺少范围。');
      revision = plan.revision;
    }
  }
}
