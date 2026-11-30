import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkRevision, choice, createDraft, projectTarget, record, reject, sameRequest, text } from './lifecycle.mjs';

const ideaGoals = ['self-use', 'learning', 'open-source', 'commercial'];
const ideaStatuses = ['inbox', 'researching', 'ready', 'paused', 'archived'];
const directions = ['support', 'contradict', 'inconclusive'];
const sourceKinds = ['observed_action', 'repeat_use', 'self_report', 'reference', 'ai_hypothesis'];
const sampleSources = new Set(['observed_action', 'repeat_use']);
const outcomes = ['success', 'failure', 'absent', 'lost'];
const reviewDecisions = ['continue', 'pivot', 'hold', 'end'];

const now = () => new Date().toISOString();
function localDay(time = new Date()) {
  const pad = (part) => String(part).padStart(2, '0');
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) reject(400, `${label}须为 ${min}–${max} 的整数。`);
  return value;
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400, `${label}须为有效记录。`);
  return value;
}

function date(value, label) {
  const day = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00.000Z`);
  if (!day || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value) reject(400, `${label}须为有效的 YYYY-MM-DD 日期。`);
  return value;
}

function createIdea(state, payload) {
  const idea = {
    id: randomUUID(),
    title: text(payload.title, '创意标题', { limit: 160 }),
    notes: text(payload.notes, '创意原话', { required: false }),
    goal: choice(payload.goal || 'self-use', ideaGoals, '项目目标'),
    status: 'inbox', revision: 1, nextAction: '', projectId: null,
    createdAt: now(),
  };
  state.ideas.push(idea);
  return idea;
}

function updateIdea(state, payload) {
  const idea = record(state.ideas, payload.id, '创意');
  checkRevision(idea, payload.expectedRevision);
  if (idea.projectId || idea.status === 'promoted') reject(409, '创意已经立项，请在项目中继续。');
  const status = choice(payload.status, ideaStatuses, '创意状态');
  const nextAction = text(payload.nextAction, '下一步', { required: false, limit: 500 });
  const revisitOn = payload.revisitOn ? date(payload.revisitOn, '复查日期') : undefined;
  if (revisitOn && status !== 'paused') reject(400, '只有暂缓的创意需要复查日期。');
  if (status !== idea.status || nextAction !== idea.nextAction || revisitOn !== idea.revisitOn) {
    Object.assign(idea, { status, nextAction, revision: idea.revision + 1 });
    if (revisitOn) idea.revisitOn = revisitOn;
    else delete idea.revisitOn;
  }
  return idea;
}

function readPlan(state, idea, payload) {
  if (payload.plan === undefined) return null;
  const plan = object(payload.plan, '实验计划');
  const startsOn = date(plan.startsOn, '开始日期');
  const endsOn = date(plan.endsOn, '截止日期');
  if (startsOn < localDay()) reject(409, '实验计划的开始日期应为今天或以后，先固定规则再收集观察。');
  if (endsOn < startsOn) reject(400, '实验截止日期不能早于开始日期。');
  const result = {
    cohort: text(plan.cohort, '目标样本', { limit: 400 }),
    eligibility: text(plan.eligibility, '纳入规则', { limit: 500 }),
    metric: text(plan.metric, '成功事件及计数方式', { limit: 500 }),
    target: integer(plan.target, '成功率门槛', 1, 100),
    minimumSample: integer(plan.minimumSample, '最少样本', 1, 10_000),
    budgetMinutes: integer(plan.budgetMinutes, '投入上限（分钟）', 1, 525_600),
    startsOn, endsOn,
  };
  if (plan.releaseId) {
    const release = record(state.releases, plan.releaseId, '发布观察');
    if (!idea.projectId || idea.projectId !== release.projectId) reject(404, '找不到此创意项目的发布观察。');
    if ((release.outcome ?? release.status) !== 'published') reject(409, '试用只能关联已记录为发布的观察。');
    if (release.observedAt && localDay(new Date(release.observedAt)) > startsOn) reject(409, '试用开始日期不能早于发布观察。');
    result.releaseId = release.id;
  }
  return result;
}

function readExperiment(state, idea, payload) {
  return {
    hypothesis: text(payload.hypothesis, '实验假设'),
    method: text(payload.method, '试验方法'),
    threshold: text(payload.threshold, '预先约定的判断标准'),
    plan: readPlan(state, idea, payload),
  };
}

export function measureExperiment(plan, observations, revision) {
  const counts = { successes: 0, failures: 0, absent: 0, lost: 0 };
  const keys = new Set();
  const fields = { success: 'successes', failure: 'failures', absent: 'absent', lost: 'lost' };
  for (const observation of observations) {
    if ((observation.planRevision ?? 1) !== revision || !sampleSources.has(observation.sourceKind) ||
      !Object.hasOwn(fields, observation.outcome) || !observation.sampleKey || keys.has(observation.sampleKey)) continue;
    keys.add(observation.sampleKey);
    counts[fields[observation.outcome]]++;
  }
  const sampleSize = keys.size;
  const observed = counts.successes + counts.failures;
  const successRate = observed ? Math.round(counts.successes * 10_000 / sampleSize) / 100 : null;
  let status = 'unknown';
  if (plan && observed) {
    if (sampleSize < plan.minimumSample) status = 'insufficient';
    else status = counts.successes * 100 >= plan.target * sampleSize ? 'met' : 'not_met';
  }
  return { status, ...counts, sampleSize, successRate };
}

function bumpIdea(idea) {
  idea.revision++;
}

function createExperiment(state, payload) {
  const idea = record(state.ideas, payload.ideaId, '创意');
  const experiment = {
    id: randomUUID(), ideaId: idea.id,
    ...readExperiment(state, idea, payload),
    revision: 1, planHistory: [], observations: [], reviews: [], createdAt: now(),
  };
  experiment.result = measureExperiment(experiment.plan, experiment.observations, experiment.revision);
  state.experiments.push(experiment);
  bumpIdea(idea);
  return experiment;
}

function reviseExperiment(state, payload) {
  const experiment = record(state.experiments, payload.id, '实验');
  const idea = record(state.ideas, experiment.ideaId, '创意');
  const revision = experiment.revision ?? 1;
  checkRevision({ revision }, payload.expectedRevision);
  const proposed = readExperiment(state, idea, payload);
  if (!proposed.plan) reject(400, '实验的新修订需要填写结构化计划。');
  const prior = { hypothesis: experiment.hypothesis, method: experiment.method, threshold: experiment.threshold, plan: experiment.plan ?? null };
  if (isDeepStrictEqual(prior, proposed)) reject(409, '实验内容没有变化。');
  const revisedAt = now();
  (experiment.planHistory ??= []).push({
    revision, ...prior, result: measureExperiment(prior.plan, experiment.observations, revision),
    startsRecordedAt: experiment.revisedAt ?? experiment.createdAt, endsRecordedAt: revisedAt,
  });
  Object.assign(experiment, proposed, { revision: revision + 1, revisedAt });
  experiment.result = measureExperiment(experiment.plan, experiment.observations, experiment.revision);
  bumpIdea(idea);
  return experiment;
}

function observeExperiment(state, payload) {
  const experiment = record(state.experiments, payload.id, '实验');
  const idea = record(state.ideas, experiment.ideaId, '创意');
  const revision = experiment.revision ?? 1;
  if (experiment.plan || payload.expectedRevision !== undefined) checkRevision({ revision }, payload.expectedRevision);
  const sourceKind = payload.sourceKind ? choice(payload.sourceKind, sourceKinds, '证据来源类型') : undefined;
  if (experiment.plan && !sourceKind) reject(400, '请标记结构化实验观察的证据来源。');
  const observation = {
    id: randomUUID(), planRevision: revision, recordedBy: 'owner',
    decision: choice(payload.decision, directions, '观察结果'),
    notes: text(payload.notes, '实际观察'),
    createdAt: now(),
  };
  if (sourceKind) {
    observation.sourceKind = sourceKind;
    observation.sourceRef = text(payload.sourceRef, '来源或匿名记录定位', { limit: 400 });
    observation.observedOn = date(payload.observedOn, '观察日期');
    if (observation.observedOn > localDay()) reject(400, '观察日期不能晚于今天。');
    if (experiment.plan && (observation.observedOn < experiment.plan.startsOn || observation.observedOn > experiment.plan.endsOn)) {
      reject(409, '观察日期超出当前实验修订的窗口。');
    }
  }
  if (payload.outcome !== undefined || payload.sampleKey) {
    if (!experiment.plan || !sampleSources.has(sourceKind)) reject(400, '只有预先设定的实验和实际行为观察可以计入样本。');
    const key = text(payload.sampleKey, '匿名样本编号', { limit: 80 }).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(key)) reject(400, '匿名样本编号只能使用字母、数字、点、下划线和连字符。');
    observation.sampleKey = key;
    observation.outcome = choice(payload.outcome, outcomes, '样本行为结果');
    if (experiment.observations.some((item) => item.planRevision === revision && item.sampleKey === key)) {
      reject(409, '该匿名样本已计入当前修订。');
    }
  }
  experiment.observations.push(observation);
  experiment.result = measureExperiment(experiment.plan, experiment.observations, revision);
  bumpIdea(idea);
  return experiment;
}

function reviewExperiment(state, payload) {
  const experiment = record(state.experiments, payload.id, '实验');
  const idea = record(state.ideas, experiment.ideaId, '创意');
  const revision = experiment.revision ?? 1;
  checkRevision({ revision }, payload.expectedRevision);
  const evidence = experiment.observations.filter((item) => (item.planRevision ?? 1) === revision);
  if (payload.expectedObservationCount !== undefined && payload.expectedObservationCount !== evidence.length) {
    reject(409, '当前实验的观察已变化，请刷新后再复盘。');
  }
  const decision = choice(payload.decision, reviewDecisions, '复盘决定');
  const review = {
    id: randomUUID(), planRevision: revision, decision,
    reason: text(payload.reason, '复盘依据'),
    nextAction: text(payload.nextAction, '下一步', { required: false, limit: 400 }),
    result: measureExperiment(experiment.plan, evidence, revision),
    evidenceIds: evidence.map((item) => item.id),
    decidedAt: now(), decidedBy: 'owner',
  };
  if (payload.spentMinutes !== undefined) review.spentMinutes = integer(payload.spentMinutes, '投入时间（分钟）', 0, 525_600);
  if (payload.revisitOn) {
    if (decision !== 'hold') reject(400, '只有暂缓决定可以设置复查日期。');
    review.revisitOn = date(payload.revisitOn, '复查日期');
  }
  if (payload.taskTitle) {
    if (!idea.projectId || !['continue', 'pivot'].includes(decision)) reject(409, '只有已立项且选择继续或调整的实验可生成后续研发草稿。');
    checkRevision(idea, payload.expectedIdeaRevision);
    const project = record(state.projects, idea.projectId, '关联项目');
    const title = text(payload.taskTitle, '后续任务标题', { limit: 140 });
    const task = createDraft(state, project, title, '', [], { ideaId: idea.id, discoveryExperimentId: experiment.id, discoveryReviewId: review.id });
    review.taskId = task.id;
  }
  (experiment.reviews ??= []).push(review);
  if (review.nextAction) idea.nextAction = review.nextAction;
  if (!idea.projectId) {
    if (decision === 'hold') idea.status = 'paused';
    else if (decision === 'end') idea.status = 'archived';
    else if (idea.status !== 'inbox' || decision === 'pivot') idea.status = 'researching';
    if (review.revisitOn) idea.revisitOn = review.revisitOn;
    else delete idea.revisitOn;
  }
  bumpIdea(idea);
  return experiment;
}

function readMvp(input) {
  const mvp = object(input, 'MVP 范围');
  if (!Array.isArray(mvp.criteria) || !mvp.criteria.length || mvp.criteria.length > 12) reject(400, 'MVP 须填写 1–12 条验收条件。');
  const criteria = mvp.criteria.map((item) => text(item, '验收条件', { limit: 160 }));
  if (new Set(criteria).size !== criteria.length) reject(400, '请合并重复的 MVP 验收条件。');
  return {
    goal: text(mvp.goal, 'MVP 目标', { limit: 400 }),
    scope: text(mvp.scope, '本版范围', { limit: 900 }),
    outOfScope: text(mvp.outOfScope, '延期内容', { limit: 600 }),
    risk: text(mvp.risk, '待验证风险', { required: false, limit: 600 }),
    budgetMinutes: integer(mvp.budgetMinutes, '投入上限（分钟）', 1, 525_600),
    criteria,
  };
}

function promoteIdea(state, payload) {
  const idea = record(state.ideas, payload.id, '创意');
  const request = {
    expectedRevision: payload.expectedRevision,
    reason: text(payload.reason, '立项理由'),
    projectId: text(payload.projectId, '项目编号', { required: false, limit: 120 }),
    taskTitle: text(payload.taskTitle, '首条任务标题', { required: false, limit: 160 }),
  };
  if (payload.mvp !== undefined) request.mvp = readMvp(payload.mvp);
  if (idea.promotion) {
    sameRequest(idea.promotion.request, request, '创意已有一条立项记录。');
    return idea;
  }
  checkRevision(idea, payload.expectedRevision);
  if (idea.projectId || idea.status !== 'ready') reject(409, '请先将创意设为待立项。');
  const previousRevision = idea.revision;
  const decidedAt = now();
  const evidence = state.experiments.filter((item) => item.ideaId === idea.id).map((item) => {
    const planRevision = item.revision ?? 1;
    return {
      experimentId: item.id, planRevision,
      observationIds: item.observations.filter((entry) => (entry.planRevision ?? 1) === planRevision).map((entry) => entry.id),
    };
  });
  const project = projectTarget(state, request.projectId, { name: idea.title, type: 'solo', description: '' });
  const mvp = request.mvp;
  const description = mvp ? `目标：${mvp.goal}\n本版范围：${mvp.scope}\n延期：${mvp.outOfScope}` : '';
  const task = createDraft(state, project, request.taskTitle, description, mvp?.criteria ?? [], { ideaId: idea.id });
  const promotion = { request, evidence, previousRevision, taskId: task?.id ?? null, decidedAt };
  Object.assign(idea, { projectId: project.id, status: 'promoted', promotion, revision: previousRevision + 1 });
  delete idea.revisitOn;
  return idea;
}

const commands = new Map([
  ['idea.create', createIdea], ['idea.update', updateIdea], ['idea.promote', promoteIdea],
  ['experiment.create', createExperiment], ['experiment.revise', reviseExperiment],
  ['experiment.observe', observeExperiment], ['experiment.review', reviewExperiment],
]);

export function handleDiscovery(state, action, payload) {
  const command = commands.get(action);
  return command ? command(state, object(payload, '请求内容')) : undefined;
}
