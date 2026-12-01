import { isDeepStrictEqual } from 'node:util';

export function indexWorkBoundaries(state) {
  const projects = new Map(state.projects.filter(project => project.structureMode === 'modular').map(project => [project.id, project]));
  if (!projects.size) return { projects };
  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  const features = new Map(state.features.map(feature => [feature.id, feature]));
  const parents = new Set(state.features.map(feature => feature.parentId));
  const plans = new Map([...projects].map(([id, project]) => [id, new Map(
    (project.planning?.active?.milestones ?? []).flatMap(milestone => milestone.tasks.map(entry => [entry.taskId, entry.dependsOn])),
  )]));
  return { projects, tasks, features, parents, plans };
}

function leaf(task, index) {
  const feature = index.features.get(task?.featureId);
  return feature && feature.projectId === task.projectId && feature.kind === 'feature' && !index.parents.has(feature.id) ? feature : null;
}

export function workBoundary(state, task, index = indexWorkBoundaries(state)) {
  if (!index.projects.has(task.projectId)) return { issue: null, scope: null };
  const feature = leaf(task, index);
  if (!feature) return { issue: 'leaf', scope: null };
  if (!task.workScope?.trim()) return { issue: 'scope', scope: null };
  const featurePath = [];
  for (let node = feature; node; node = index.features.get(node.parentId)) {
    if (node.projectId !== task.projectId || featurePath.includes(node.id) || featurePath.length === 8) return { issue: 'leaf', scope: null };
    featurePath.unshift(node.id);
  }
  const mode = task.workKind ?? 'feature';
  const dependencies = [];
  if (mode === 'integration') {
    for (const taskId of index.plans.get(task.projectId).get(task.id) ?? []) {
      const preceding = index.tasks.get(taskId);
      const target = preceding?.projectId === task.projectId ? leaf(preceding, index) : null;
      if (target && target.id !== feature.id) dependencies.push({ taskId, featureId: target.id });
    }
    if (new Set(dependencies.map(item => item.featureId)).size < 2) return { issue: 'integration', scope: null };
    dependencies.sort((left, right) => left.taskId.localeCompare(right.taskId));
  }
  return { issue: null, scope: { mode, featurePath, workScope: task.workScope, dependencies } };
}

export function workBoundaryIssue(boundary, handoff) {
  if (boundary.issue) return boundary.issue;
  if (boundary.scope && handoff && !isDeepStrictEqual(boundary.scope, handoff.workBoundary)) return 'changed';
  return null;
}

export const workBoundaryMessages = {
  leaf: '先把任务关联到一个可单独验收的具体功能。模块有下级时，请选择其中一个功能。',
  scope: '先写清这次只改什么。',
  integration: '在项目计划中为联调任务添加至少两个不同功能的前置任务，再生效计划。',
  changed: '功能边界已更新。请确认新修订，再生成任务说明。',
};

export function validateWorkBoundaries(state) {
  const invalid = () => { throw new Error('备份中的项目功能边界无效。'); };
  if (state.projects.some(project => project.structureMode !== undefined && project.structureMode !== 'modular')) invalid();
  const validMode = value => ['feature', 'integration'].includes(value);
  const validText = value => typeof value === 'string' && value.length <= 1200;
  const features = new Map(state.features.map(feature => [feature.id, feature]));
  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  for (const task of state.tasks) {
    if ((task.workScope !== undefined && !validText(task.workScope)) ||
        (task.workKind !== undefined && !validMode(task.workKind))) invalid();
  }
  for (const handoff of state.handoffs) {
    const scope = handoff.workBoundary;
    if (scope === undefined) continue;
    if (!scope || !validMode(scope.mode) || !validText(scope.workScope) || !scope.workScope.trim() ||
        !Array.isArray(scope.featurePath) || !scope.featurePath.length || scope.featurePath.length > 8 ||
        scope.featurePath.some(id => features.get(id)?.projectId !== handoff.projectId) ||
        !isDeepStrictEqual(scope.featurePath, handoff.featureContext?.path?.map(part => part.id)) ||
        !Array.isArray(scope.dependencies) || scope.dependencies.some(item => !item ||
          tasks.get(item.taskId)?.projectId !== handoff.projectId || features.get(item.featureId)?.projectId !== handoff.projectId) ||
        (scope.mode === 'feature' ? scope.dependencies.length !== 0 : new Set(scope.dependencies.map(item => item.featureId)).size < 2)) invalid();
  }
}
