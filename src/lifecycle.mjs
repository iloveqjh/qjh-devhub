import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertActiveProject } from './project-management.mjs';

const opportunityStatuses = ['inbox', 'discovery', 'ready', 'paused', 'archived'];
const observationTypes = ['acceptance', 'handover', 'payment'];

function reject(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function text(value, label, { required = true, limit = 4000 } = {}) {
  if (!required && (value === undefined || value === null)) return '';
  if (typeof value !== 'string') reject(400, `${label}必须是文本。`);
  const result = value.trim();
  if (required && !result) reject(400, `请填写${label}。`);
  if (result.length > limit) reject(400, `${label}最多 ${limit} 字。`);
  return result;
}

function choice(value, options, label) {
  if (!options.includes(value)) reject(400, `${label}无效。`);
  return value;
}

function record(records, id, label) {
  const key = text(id, `${label}编号`, { limit: 120 });
  const item = records.find((entry) => entry.id === key);
  if (!item) reject(404, `找不到${label}。`);
  return item;
}

function checkRevision(item, expectedRevision) {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    reject(400, '缺少有效的修订号。');
  }
  if (item.revision !== expectedRevision) reject(409, '记录已更新，请刷新后再提交。');
}

function criteriaList(value, required = true) {
  if (!Array.isArray(value) || value.length > 30) {
    reject(400, '验收条件应为最多 30 项的列表。');
  }
  const criteria = value.map((entry) => text(entry, '验收条件', { limit: 280 }));
  if (required && !criteria.length) reject(400, '请填写至少一条验收条件。');
  if (new Set(criteria).size !== criteria.length) reject(400, '请合并重复的验收条件。');
  return criteria;
}

function projectTarget(state, requestedProjectId, defaults) {
  if (requestedProjectId) {
    const project = record(state.projects, requestedProjectId, '项目');
    assertActiveProject(project);
    return project;
  }
  const project = { id: randomUUID(), ...defaults, createdAt: new Date().toISOString() };
  state.projects.push(project);
  return project;
}

function createDraft(state, project, title, description, criteria, origin) {
  if (!title) return null;
  assertActiveProject(project);
  const task = {
    id: randomUUID(), projectId: project.id, title, description, criteria: [...criteria],
    status: 'inbox', revision: 1, scopeHold: false, createdAt: new Date().toISOString(),
    ...origin,
  };
  state.tasks.push(task);
  return task;
}

function sameRequest(saved, requested, message) {
  if (!isDeepStrictEqual(saved, requested)) reject(409, message);
}

export { checkRevision, choice, createDraft, projectTarget, record, reject, sameRequest, text };

function createOpportunity(state, payload) {
  const opportunity = {
    id: randomUUID(),
    name: text(payload.name, '商机名称', { limit: 160 }),
    client: text(payload.client, '客户名称', { limit: 160 }),
    notes: text(payload.notes, '商机原话', { required: false }),
    status: 'inbox', revision: 1, nextAction: '', scope: '', criteria: [], engagementId: null,
    quotes: [], agreements: [], activeQuoteId: null,
    createdAt: new Date().toISOString(),
  };
  state.opportunities.push(opportunity);
  return opportunity;
}

function updateOpportunity(state, payload) {
  const opportunity = record(state.opportunities, payload.id, '商机');
  checkRevision(opportunity, payload.expectedRevision);
  if (opportunity.engagementId || opportunity.status === 'engaged') {
    reject(409, '商机已启动履约，请在委托记录中管理范围。');
  }
  const status = choice(payload.status, opportunityStatuses, '商机状态');
  const nextAction = text(payload.nextAction, '下一步', { required: false, limit: 500 });
  const scope = payload.scope === undefined ? opportunity.scope : text(payload.scope, '范围草案', { required: false });
  const criteria = payload.criteria === undefined ? opportunity.criteria : criteriaList(payload.criteria, false);
  if (!sameScope(opportunity, { scope, criteria })) opportunity.activeQuoteId = null;
  Object.assign(opportunity, { status, nextAction, scope, criteria, revision: opportunity.revision + 1 });
  return opportunity;
}

function money(amountCents, currency) {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    reject(400, '金额须为有效的正整数最小货币单位。');
  }
  const code = text(currency, '币种', { limit: 3 }).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) reject(400, '币种须为 3 位字母代码。');
  return { amountCents, currency: code };
}

function dateOnly(value) {
  const date = text(value, '到期日期', { limit: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) reject(400, '到期日期须使用 YYYY-MM-DD。');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) reject(400, '到期日期无效。');
  return date;
}

function occurrence(value, recordedAt) {
  if (value === undefined || value === null || value === '') return recordedAt;
  const input = text(value, '发生时间', { limit: 35 });
  const day = input.split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(input)) {
    reject(400, '发生时间格式无效。');
  }
  dateOnly(day);
  const time = new Date(input);
  if (!Number.isFinite(time.getTime()) || time > new Date(recordedAt)) reject(400, '发生时间无效或晚于当前时间。');
  return time.toISOString();
}

function quoteTarget(state, payload) {
  const opportunity = record(state.opportunities, payload.id, '商机');
  checkRevision(opportunity, payload.expectedRevision);
  if (opportunity.engagementId || opportunity.status === 'engaged') reject(409, '委托已启动，请在委托中记录范围变更。');
  if (!opportunity.scope || !opportunity.criteria.length) reject(409, '请先记录拟报价范围和验收条件。');
  return opportunity;
}

function sameScope(first, second) {
  return first.scope === second.scope && isDeepStrictEqual(first.criteria, second.criteria);
}

function createQuote(state, payload) {
  const opportunity = quoteTarget(state, payload);
  const amounts = money(payload.amountCents, payload.currency);
  const notes = text(payload.notes, '报价备注', { required: false });
  const quotes = opportunity.quotes ??= [];
  const quote = {
    id: randomUUID(), version: quotes.length + 1, scope: opportunity.scope, criteria: [...opportunity.criteria],
    ...amounts, notes, createdAt: new Date().toISOString(),
  };
  quotes.push(quote);
  opportunity.revision++;
  return quote;
}

function confirmQuote(state, payload) {
  const opportunity = quoteTarget(state, payload);
  const quotes = opportunity.quotes ?? [];
  const quote = record(quotes, payload.quoteId, '报价');
  if (quote.confirmation || quote.id !== quotes.at(-1)?.id || !sameScope(quote, opportunity)) {
    reject(409, '请确认基于当前范围的最新报价。');
  }
  const recordedAt = new Date().toISOString();
  quote.confirmation = {
    source: text(payload.source, '客户确认来源'),
    confirmedBy: text(payload.confirmedBy, '确认人', { limit: 160 }),
    occurredAt: occurrence(payload.occurredAt, recordedAt), recordedAt,
  };
  opportunity.activeQuoteId = quote.id;
  opportunity.revision++;
  return quote;
}

function confirmedQuote(opportunity, quoteId, scope) {
  const quote = record(opportunity.quotes ?? [], quoteId, '报价');
  if (!quote.confirmation || opportunity.activeQuoteId !== quote.id || !sameScope(quote, scope)) {
    reject(409, '报价须已确认并与本次交付范围一致。');
  }
  return quote;
}

function recordAgreement(state, payload) {
  const opportunity = quoteTarget(state, payload);
  const recordedAt = new Date().toISOString();
  const quote = payload.quoteId ? confirmedQuote(opportunity, payload.quoteId, opportunity) : null;
  const reference = text(payload.reference, '确认文件或记录引用');
  const confirmedBy = text(payload.confirmedBy, '确认人', { limit: 160 });
  const occurredAt = occurrence(payload.occurredAt, recordedAt);
  const agreements = opportunity.agreements ??= [];
  const agreement = {
    id: randomUUID(), version: agreements.length + 1, scope: opportunity.scope, criteria: [...opportunity.criteria],
    ...(quote && { quoteId: quote.id }), reference, confirmedBy, occurredAt, recordedAt,
  };
  agreements.push(agreement);
  opportunity.revision++;
  return agreement;
}

function scopeProjection(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) reject(400, '研发范围格式无效。');
  const criteria = criteriaList(value.criteria);
  if (criteria.length > 12 || criteria.some((item) => item.length > 160)) reject(400, '研发验收条件最多 12 项，每项最多 160 字。');
  return { scope: text(value.scope, '可向研发共享的范围'), criteria };
}

function startEngagement(state, payload) {
  const opportunity = record(state.opportunities, payload.id, '商机');
  const request = {
    expectedRevision: payload.expectedRevision,
    scope: text(payload.scope, '已确认的交付范围'),
    criteria: criteriaList(payload.criteria),
    confirmation: text(payload.confirmation, '确认依据'),
    projectId: text(payload.projectId, '项目编号', { required: false, limit: 120 }),
    taskTitle: text(payload.taskTitle, '首条任务标题', { required: false, limit: 160 }),
  };
  const quoteId = text(payload.quoteId, '报价编号', { required: false, limit: 120 });
  const agreementId = text(payload.agreementId, '确认依据编号', { required: false, limit: 120 });
  const developmentScope = scopeProjection(payload.developmentScope);
  const developmentProjectName = text(payload.developmentProjectName, '研发显示名称', { required: false, limit: 100 });
  if (quoteId) request.quoteId = quoteId;
  if (agreementId) request.agreementId = agreementId;
  if (developmentScope) request.developmentScope = developmentScope;
  if (developmentProjectName) request.developmentProjectName = developmentProjectName;
  if (opportunity.engagementId) {
    const existing = record(state.engagements, opportunity.engagementId, '委托');
    sameRequest(existing.startRequest, request, '该商机已有一条正式委托。');
    return existing;
  }
  checkRevision(opportunity, payload.expectedRevision);
  if (opportunity.status !== 'ready') reject(409, '请先将商机设为待启动。');
  const { scope, criteria, confirmation } = request;
  const agreement = agreementId ? record(opportunity.agreements ?? [], agreementId, '商务确认') : null;
  if (agreement && !sameScope(agreement, request)) reject(409, '商务确认与本次交付范围不一致。');
  if (quoteId && agreement?.quoteId && quoteId !== agreement.quoteId) reject(409, '所选报价与商务确认不一致。');
  const quoted = quoteId || agreement?.quoteId;
  if (quoted) confirmedQuote(opportunity, quoted, request);
  const createdAt = new Date().toISOString();
  const projection = { ...(developmentScope ?? { scope: '', criteria: [] }), revision: 1, createdAt, explicit: Boolean(developmentScope) };
  const project = projectTarget(state, request.projectId, {
    name: developmentProjectName || `客户委托 ${opportunity.id.slice(0, 6)}`, type: 'client', description: '',
  });
  const engagement = {
    id: randomUUID(), name: opportunity.name, opportunityId: opportunity.id, projectId: project.id,
    scope, criteria, revision: 1, observations: [], paymentObligations: [], createdAt, startRequest: request,
    developmentProjection: projection,
    ...(quoted && { quoteId: quoted }), ...(agreement && { agreementId: agreement.id }),
    history: [{ revision: 1, scope, criteria, confirmation, affectedTaskIds: [], developmentProjection: projection, createdAt }],
  };
  const task = createDraft(state, project, request.taskTitle, projection.scope, projection.criteria, { engagementId: engagement.id, commercialScopeRevision: 1 });
  engagement.initialTaskId = task?.id ?? null;
  state.engagements.push(engagement);
  Object.assign(opportunity, {
    scope, criteria, engagementId: engagement.id, status: 'engaged', revision: opportunity.revision + 1,
  });
  return engagement;
}

function changeEngagement(state, payload) {
  const engagement = record(state.engagements, payload.id, '委托');
  checkRevision(engagement, payload.expectedRevision);
  const scope = text(payload.scope, '新确认的交付范围');
  const criteria = criteriaList(payload.criteria);
  const confirmation = text(payload.confirmation, '变更确认依据');
  const developmentScope = scopeProjection(payload.developmentScope);
  if (!Array.isArray(payload.affectedTaskIds) || payload.affectedTaskIds.length > 50) {
    reject(400, '请选择本次变更影响的任务，最多 50 项。');
  }
  const tasks = [...new Set(payload.affectedTaskIds)].map((id) => {
    const task = record(state.tasks, id, '受影响任务');
    const currentEngagement = task.pendingCommercialScope?.engagementId ?? task.engagementId;
    if (task.projectId !== engagement.projectId || (currentEngagement && currentEngagement !== engagement.id)) {
      reject(404, '找不到该委托可关联的受影响任务。');
    }
    return task;
  });
  const sameProjection = !developmentScope || (engagement.developmentProjection && sameScope(developmentScope, engagement.developmentProjection));
  if (sameScope(engagement, { scope, criteria }) && sameProjection) {
    reject(409, '范围及验收条件没有变化。');
  }
  const revision = engagement.revision + 1;
  const createdAt = new Date().toISOString();
  const projection = developmentScope
    ? { ...developmentScope, revision, createdAt, explicit: true }
    : engagement.developmentProjection?.explicit === true ? engagement.developmentProjection : { scope: '', criteria: [], revision, createdAt, explicit: false };
  engagement.history.push({
    revision, scope, criteria, confirmation, affectedTaskIds: tasks.map((task) => task.id),
    developmentProjection: projection, createdAt,
  });
  Object.assign(engagement, { scope, criteria, revision, developmentProjection: projection });
  for (const task of tasks) {
    task.scopeHold = true;
    task.pendingCommercialScope = { engagementId: engagement.id, revision, scope: projection.scope, criteria: projection.criteria };
  }
  return engagement;
}

function observeEngagement(state, payload) {
  const engagement = record(state.engagements, payload.id, '委托');
  const createdAt = new Date().toISOString();
  const observation = {
    id: randomUUID(),
    type: choice(payload.type, observationTypes, '观察类型'),
    notes: text(payload.notes, '实际记录'),
    milestone: text(payload.milestone, '里程碑', { required: false, limit: 160 }),
    scopeRevision: engagement.revision,
    createdAt, occurredAt: occurrence(payload.occurredAt, createdAt),
  };
  if (payload.sourceRef) observation.sourceRef = text(payload.sourceRef, '来源引用');
  if (payload.candidateId) {
    const candidate = record(state.candidates, payload.candidateId, '候选版本');
    if (candidate.projectId !== engagement.projectId) reject(404, '找不到该委托项目的候选版本。');
    observation.candidateId = candidate.id;
    observation.candidateDigest = candidate.digest;
  }
  if (observation.type === 'payment') {
    Object.assign(observation, money(payload.amountCents, payload.currency));
    const receiptReference = text(payload.receiptReference, '到账凭据编号', { required: false, limit: 200 });
    if (receiptReference && engagement.observations.some((item) => item.type === 'payment' && item.receiptReference === receiptReference)) {
      reject(409, '该到账凭据已登记。');
    }
    if (receiptReference) observation.receiptReference = receiptReference;
    if (payload.obligationId) {
      const obligation = record(engagement.paymentObligations ?? [], payload.obligationId, '应收节点');
      if (obligation.currency !== observation.currency) reject(409, '实际到账和应收节点币种须一致。');
      if (observation.milestone && obligation.milestone && observation.milestone !== obligation.milestone) reject(409, '里程碑与应收节点不一致。');
      observation.obligationId = obligation.id;
      observation.milestone ||= obligation.milestone;
    }
  }
  if (observation.type === 'acceptance' && payload.outcome) {
    observation.outcome = choice(payload.outcome, ['accepted', 'conditional', 'rejected'], '客户验收结果');
    observation.externalActor = text(payload.externalActor, '客户确认人', { limit: 160 });
    observation.sourceRef = text(payload.sourceRef, '客户验收来源');
    if (observation.outcome === 'conditional' || payload.conditions?.length) {
      observation.conditions = criteriaList(payload.conditions);
    }
    if (observation.candidateId) {
      const candidate = record(state.candidates, observation.candidateId, '候选版本');
      const task = state.tasks.find((item) => item.id === candidate.taskId);
      if (!task || task.scopeHold || task.revision !== candidate.revision || task.currentCandidateId !== candidate.id) {
        reject(409, '请为当前任务修订选择可用候选。');
      }
    }
  }
  if (observation.type === 'handover' && payload.outcome) {
    observation.outcome = choice(payload.outcome, ['completed', 'pending'], '移交结果');
    observation.sourceRef = text(payload.sourceRef, '移交记录来源');
  }
  engagement.observations.push(observation);
  return engagement;
}

function addPaymentObligation(state, payload) {
  const engagement = record(state.engagements, payload.id, '委托');
  const obligation = {
    id: randomUUID(), title: text(payload.title, '应收节点名称', { limit: 160 }),
    ...money(payload.amountCents, payload.currency), dueDate: dateOnly(payload.dueDate),
    milestone: text(payload.milestone, '里程碑', { required: false, limit: 160 }),
    scopeRevision: engagement.revision, createdAt: new Date().toISOString(),
  };
  (engagement.paymentObligations ??= []).push(obligation);
  return obligation;
}

function correctPayment(state, payload) {
  const engagement = record(state.engagements, payload.id, '委托');
  const receipt = record(engagement.observations.filter((item) => item.type === 'payment'), payload.receiptId, '实际到账凭据');
  const corrected = engagement.observations.filter((item) => item.type === 'payment_correction' && item.receiptId === receipt.id)
    .reduce((total, item) => total + item.amountCents, 0);
  const remaining = receipt.amountCents - corrected;
  const amountCents = payload.amountCents ?? remaining;
  if (remaining <= 0 || amountCents > remaining) reject(409, '冲正金额超过该到账可用余额。');
  const createdAt = new Date().toISOString();
  const correction = {
    id: randomUUID(), type: 'payment_correction', receiptId: receipt.id,
    ...money(amountCents, receipt.currency), notes: text(payload.notes, '冲正理由'),
    ...(receipt.obligationId && { obligationId: receipt.obligationId }),
    milestone: receipt.milestone ?? '', scopeRevision: receipt.scopeRevision,
    createdAt, occurredAt: occurrence(payload.occurredAt, createdAt),
  };
  if (correction.occurredAt < (receipt.occurredAt ?? receipt.createdAt)) reject(400, '冲正时间不能早于原到账时间。');
  engagement.observations.push(correction);
  return correction;
}

function localDate(now = new Date()) {
  const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 10);
}

function milestoneFacts(observations) {
  const byMilestone = new Map();
  for (const item of observations) {
    if (!['acceptance', 'handover'].includes(item.type)) continue;
    const name = item.milestone ?? '';
    if (!byMilestone.has(name)) byMilestone.set(name, { name, acceptance: 'pending', handover: 'pending' });
    const summary = byMilestone.get(name);
    const evidenceKey = `${item.type}EvidenceId`;
    if (item.outcome) {
      summary[item.type] = item.outcome;
      summary[evidenceKey] = item.id;
    } else if (!summary[evidenceKey] && summary[item.type] === 'pending') {
      summary[item.type] = 'recorded';
    }
  }
  return byMilestone;
}

function paymentSummary(engagement, asOfDate) {
  const totals = new Map();
  const credited = new Map();
  function account(currency) {
    if (!totals.has(currency)) totals.set(currency, { currency, requiredCents: 0, receivedCents: 0, unallocatedCents: 0, remainingCents: 0 });
    return totals.get(currency);
  }
  for (const item of engagement.observations ?? []) {
    if (!['payment', 'payment_correction'].includes(item.type)) continue;
    const change = item.type === 'payment' ? item.amountCents : -item.amountCents;
    const total = account(item.currency);
    total.receivedCents += change;
    if (item.obligationId) credited.set(item.obligationId, (credited.get(item.obligationId) ?? 0) + change);
    else total.unallocatedCents += change;
  }
  const obligations = (engagement.paymentObligations ?? []).map((obligation) => {
    const receivedCents = credited.get(obligation.id) ?? 0;
    const remainingCents = Math.max(obligation.amountCents - receivedCents, 0);
    const late = obligation.dueDate < asOfDate;
    const status = remainingCents === 0 ? 'paid' : receivedCents > 0 ? (late ? 'partial_overdue' : 'partial') : (late ? 'overdue' : 'pending');
    const total = account(obligation.currency);
    total.requiredCents += obligation.amountCents;
    total.remainingCents += remainingCents;
    return { ...obligation, receivedCents, remainingCents, status };
  });
  const status = !obligations.length ? 'unplanned' : obligations.some((item) => item.remainingCents) ? 'outstanding' : 'settled';
  return { status, obligations, totals: [...totals.values()].sort((first, second) => first.currency.localeCompare(second.currency)) };
}

export function summarizeEngagement(engagement, asOfDate = localDate()) {
  const observations = (engagement.observations ?? []).filter((item) => item.scopeRevision === engagement.revision)
    .sort((first, second) => (first.occurredAt ?? first.createdAt).localeCompare(second.occurredAt ?? second.createdAt));
  const facts = milestoneFacts(observations);
  const direct = facts.get('') ?? { acceptance: 'pending', handover: 'pending' };
  return {
    acceptance: direct.acceptance, handover: direct.handover,
    milestones: [...facts.values()].filter((item) => item.name), payment: paymentSummary(engagement, asOfDate),
  };
}

const commands = new Map([
  ['opportunity.create', createOpportunity],
  ['opportunity.update', updateOpportunity],
  ['opportunity.quote.create', createQuote],
  ['opportunity.quote.confirm', confirmQuote],
  ['opportunity.agreement.record', recordAgreement],
  ['engagement.start', startEngagement],
  ['engagement.change', changeEngagement],
  ['engagement.observe', observeEngagement],
  ['engagement.payment.add', addPaymentObligation],
  ['engagement.payment.correct', correctPayment],
]);

export function handleLifecycle(state, action, payload) {
  const command = commands.get(action);
  if (!command) return undefined;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject(400, '请求内容无效。');
  return command(state, payload);
}
