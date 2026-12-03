import { checkRevision, record, reject, text } from './lifecycle.mjs';

const exampleKind = 'devhub-onboarding-bills-v1';
const exampleCriteria = ['显示操作提示', '保留原有浅色主题'];

function fields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    reject(400, '起步请求包含不支持的字段。');
  }
}

function createProject(input, apply) {
  fields(input, ['name', 'goal', 'taskTitle', 'criterion', 'structureMode']);
  const name = text(input.name, '项目名称', { limit: 100 });
  const goal = text(input.goal, '项目目标', { limit: 400 });
  const taskTitle = text(input.taskTitle, '首项任务', { limit: 140, required: false });
  const criterion = text(input.criterion, '验收条件', { limit: 280, required: false });
  const project = apply('project.create', { name, description: goal, structureMode: input.structureMode });
  const task = taskTitle || criterion ? apply('task.create', {
    projectId: project.id, title: taskTitle || '完成第一项可验收成果', criteria: criterion ? [criterion] : [],
  }) : null;
  return { projectId: project.id, taskId: task?.id ?? null };
}

function captureRequest(input, apply) {
  fields(input, ['request']);
  const cleaned = text(input.request, '需求原话', { limit: 3000 });
  if (input.request.length > 3000) reject(400, '需求原话最多 3000 字。');
  const idea = apply('idea.create', { title: cleaned.split(/\r?\n/, 1)[0].slice(0, 140), notes: cleaned });
  idea.notes = input.request;
  idea.deliveryRequest = true;
  return idea;
}

function routeRequest(state, input, apply) {
  fields(input, ['id', 'expectedRevision', 'projectId', 'title', 'criteria', 'featureId', 'scope']);
  const idea = currentRequest(state, input);
  if (idea.status !== 'inbox') reject(409, '请先恢复或核对这份需求草稿。');
  const project = state.projects.find(item => item.id === input.projectId);
  if (!project) reject(404, '找不到项目。');
  const feature = input.featureId == null ? null : record(state.features, input.featureId, '功能');
  if (feature && feature.projectId !== project.id) reject(404, '该项目中不存在此功能。');
  if (feature && (feature.kind !== 'feature' || state.features.some(node => node.parentId === feature.id))) {
    reject(409, '请选择一个具体的末级功能。');
  }
  const scope = text(input.scope, '本次修改范围', { limit: 1200, required: false });
  const task = apply('task.create', {
    projectId: project.id, title: input.title, criteria: input.criteria,
    ...(feature && { featureId: feature.id }),
    ...(project.structureMode === 'modular' ? { workScope: scope } : { description: scope }),
  });
  task.ideaId = idea.id;
  Object.assign(idea, { status: 'promoted', projectId: task.projectId, routedTaskId: task.id, revision: idea.revision + 1 });
  return { id: idea.id, projectId: task.projectId, taskId: task.id };
}

function currentRequest(state, input) {
  const idea = record(state.ideas, input.id, '需求草稿');
  if (idea.deliveryRequest !== true) reject(404, '找不到需求草稿。');
  checkRevision(idea, input.expectedRevision);
  return idea;
}

function setRequestStatus(state, input, apply) {
  fields(input, ['id', 'expectedRevision', 'status']);
  currentRequest(state, input);
  if (!['inbox', 'paused', 'archived'].includes(input.status)) reject(400, '请选择有效的需求状态。');
  return apply('idea.update', input);
}

function resolveExample(state, project) {
  const example = project.onboardingExample;
  const task = state.tasks.find((entry) => entry.id === example.taskId && entry.projectId === project.id);
  const feature = state.features.find((entry) => entry.id === example.featureId && entry.projectId === project.id);
  if (!task || !feature) reject(409, '找不到合成示例的起步任务或功能。');
  return { task, feature };
}

function prepareExampleCodeMap(state, project, feature, apply) {
  if (project.onboardingExample.codeMapSeeded) return;
  if (feature.revision === 1 && !state.codeLinks.some((link) => link.featureId === feature.id)) {
    apply('feature.linkCode', { featureId: feature.id, kind: 'data', path: 'settings.json', symbol: 'showHints', note: '合成示例用此配置控制提示是否可见。' });
  }
  project.onboardingExample.codeMapSeeded = true;
}

function openExample(state, input, apply) {
  fields(input, []);
  const existing = state.projects.find((project) => project.onboardingExample?.kind === exampleKind);
  if (existing) {
    const { task, feature } = resolveExample(state, existing);
    prepareExampleCodeMap(state, existing, feature, apply);
    return { projectId: existing.id, taskId: task.id, featureId: feature.id, reused: true };
  }

  const goal = '让首次导入样例账单的人知道下一步怎么做';
  const project = apply('project.create', {
    name: '合成示例 · 本地账单整理器', type: '合成示例',
    description: `${goal}。本示例用于练习项目推进、功能定位和人工验收，数据与配置均为合成。`,
  });
  const projectId = project.id;
  const component = apply('feature.create', { projectId, kind: 'component', name: '账单应用' });
  const feature = apply('feature.create', { projectId, parentId: component.id, kind: 'feature', name: '首次导入提示' });
  const preview = apply('feature.create', { projectId, parentId: component.id, kind: 'feature', name: 'CSV 预览反馈' });
  const first = apply('task.create', {
    projectId, featureId: feature.id, title: '让新用户看到操作提示',
    description: '只在账单整理器里增加首次导入提示。继续使用现有的浅色界面。',
    criteria: exampleCriteria,
  });
  first.fixture = true;
  apply('task.confirm', { id: first.id, expectedRevision: first.revision });
  const second = apply('task.create', {
    projectId, featureId: preview.id, title: '复查 CSV 预览中的操作引导',
    description: '提示配置通过人工验收后，再核对样例导入预览里是否能找到后续操作。',
    criteria: ['预览说明下一步是确认还是取消导入'],
  });
  apply('task.confirm', { id: second.id, expectedRevision: second.revision });
  const plan = apply('project.plan.save', {
    projectId, expectedRevision: 0, goal, inScope: '合成提示配置和 CSV 导入预览反馈', outOfScope: '真实账单、银行连接、对外发布',
    milestones: [{ title: '完成一次可验收的合成导入流程', outcome: '提示配置通过检查，并确认预览中的下一步清楚可见', tasks: [
      { taskId: first.id }, { taskId: second.id, dependsOn: [first.id] },
    ] }],
  });
  apply('project.plan.approve', { projectId, expectedRevision: plan.planning.draft.revision });
  project.onboardingExample = { kind: exampleKind, taskId: first.id, featureId: feature.id, revision: first.revision };
  prepareExampleCodeMap(state, project, feature, apply);
  return { projectId, taskId: first.id, featureId: feature.id, reused: false };
}

function simulateExampleDelivery(state, input, apply, applyExample) {
  fields(input, ['taskId', 'practice']);
  if (input.practice !== undefined && typeof input.practice !== 'boolean') reject(400, '示例练习选项无效。');
  const task = record(state.tasks, input.taskId, '任务');
  const project = state.projects.find((item) => item.id === task.projectId && item.onboardingExample?.kind === exampleKind);
  if (!project || project.onboardingExample.taskId !== task.id) reject(404, '找不到此任务的起步示例。');
  resolveExample(state, project);
  if (task.revision !== project.onboardingExample.revision || task.scopeHold || !task.fixture ||
      task.criteria.length !== exampleCriteria.length || !exampleCriteria.every((criterion) => task.criteria.includes(criterion))) {
    reject(409, '此任务的验收范围已经改变，请使用当前任务的正常交接流程。');
  }
  const { id: taskId, projectId, revision } = task;
  const reportId = `onboarding-example-${taskId}`;
  let delivery = state.deliveries.find((item) => item.projectId === projectId && item.taskId === taskId &&
    item.revision === revision && item.reportId === reportId && item.source === 'onboarding_example');
  let candidate = delivery && state.candidates.find((item) => item.deliveryId === delivery.id);
  if (candidate) return { projectId, taskId, candidateId: candidate.id };
  if (task.currentCandidateId) reject(409, '此示例已有验收候选，请先查看现有候选。');
  if (!delivery) {
    const theme = input.practice && revision === 1 ? 'dark' : 'light';
    const handoff = state.handoffs.findLast((item) => item.projectId === projectId && item.taskId === taskId && item.revision === revision) ??
      apply('handoff.create', { taskId });
    delivery = applyExample('delivery.submit', {
      schemaVersion: 1, projectId, taskId, revision, handoffId: handoff.id, inputDigest: handoff.inputDigest, reportId,
      summary: '模拟示例：已提交操作提示和主题的合成配置。请核对这两个结果。',
      artifact: { path: 'settings.json', content: { showHints: true, theme } },
    });
  }
  candidate = applyExample('candidate.create', { deliveryId: delivery.id });
  applyExample('candidate.check', { id: candidate.id });
  return { projectId, taskId, candidateId: candidate.id };
}

export function handleOnboarding(state, action, input, { apply, applyExample }) {
  switch (action) {
    case 'onboarding.createProject': return createProject(input, apply);
    case 'onboarding.captureRequest': return captureRequest(input, apply);
    case 'onboarding.routeRequest': return routeRequest(state, input, apply);
    case 'onboarding.setRequestStatus': return setRequestStatus(state, input, apply);
    case 'onboarding.openExample': return openExample(state, input, apply);
    case 'onboarding.simulateExampleDelivery': return simulateExampleDelivery(state, input, apply, applyExample);
    case 'onboarding.retryExample': {
      fields(input, ['taskId', 'expectedRevision']);
      const task = record(state.tasks, input.taskId, '任务');
      const example = state.projects.find(item => item.id === task.projectId)?.onboardingExample;
      const candidate = state.candidates.find(item => item.id === task.currentCandidateId);
      const delivery = state.deliveries.find(item => item.id === candidate?.deliveryId);
      if (example?.kind !== exampleKind || example.taskId !== task.id || example.revision !== task.revision ||
          task.status !== 'needs_changes' || candidate?.status !== 'returned' || delivery?.source !== 'onboarding_example') {
        reject(409, '只能重新演练当前已退回的模拟交付。');
      }
      apply('task.confirm', { id: task.id, expectedRevision: input.expectedRevision });
      example.revision = task.revision;
      return simulateExampleDelivery(state, { taskId: task.id }, apply, applyExample);
    }
    default: return undefined;
  }
}
