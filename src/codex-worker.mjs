import { applyAction } from './core.mjs';
import { verifyPrerequisiteFiles } from './project-checks.mjs';
import { CodexRunError } from './codex-supervision.mjs';

function hasAgentReceipts(state, run, delivery, grantId, directionAttempt) {
  const observed = (action, target) => state.audit.some(entry => entry.actor === 'agent' && entry.actorId === grantId &&
    entry.action === action && entry.target === target);
  if (!observed('handoff.read', run.handoffId) || !observed('delivery.submit', delivery.id)) return false;
  return directionAttempt == null || state.directionReports.some(report => report.handoffId === run.handoffId &&
    report.projectId === run.projectId && report.taskId === run.taskId && report.revision === run.revision && report.source === 'agent' &&
    report.reportId === `${run.reportId}-direction-${directionAttempt}` && observed('direction.report', report.id));
}

export function managedDelivery(state, run, strict = true) {
  const matches = state.deliveries.filter(item => item.handoffId === run.handoffId && item.reportId === run.reportId);
  if (!matches.length) return null;
  const [item] = matches;
  const grant = state.grants.find(grant => grant.id === item.sourceIdentity && grant.codexRunId === run.id &&
    grant.reportId === run.reportId && grant.handoffId === run.handoffId);
  if (matches.length !== 1 || item.source !== 'agent' || item.projectId !== run.projectId || item.taskId !== run.taskId ||
      item.revision !== run.revision || !grant ||
      (grant.codexStage && !hasAgentReceipts(state, run, item, grant.id, grant.codexStage === 'repair' ? grant.codexAttempt : null))) {
    if (strict) throw new CodexRunError('已保存的报告缺少此受管运行的来源、修订或执行回执。');
    return null;
  }
  return item;
}

export function currentManagedReceipt(state, run, grantId, repair) {
  const current = state.codexRuns.find(item => item.id === run.id);
  const handoff = state.handoffs.find(item => item.id === run.handoffId);
  const task = state.tasks.find(item => item.id === run.taskId);
  const project = state.projects.find(item => item.id === run.projectId);
  if (current?.status !== 'running' || current.attempt !== run.attempt || current.grantId !== grantId ||
    current.handoffId !== run.handoffId || current.reportId !== run.reportId || !project || (project.activity ?? 'active') !== 'active' ||
    task?.projectId !== project.id || task.revision !== run.revision || (task.activity ?? 'active') !== 'active' ||
    handoff?.taskId !== task.id || handoff.revision !== run.revision || (handoff.handoffEpoch ?? 0) !== (task.handoffEpoch ?? 0)) return null;
  const delivery = managedDelivery(state, run, false);
  if (!delivery || delivery.sourceIdentity !== grantId || !state.grants.some(grant => grant.id === grantId && !grant.revokedAt)) return null;
  return hasAgentReceipts(state, run, delivery, grantId, repair ? run.attempt : null) ? delivery : null;
}

export function createCodexWorker({ store, executor, verifiedFiles, onError }) {
  const enabled = executor?.available === true;
  let active;
  let timer;
  let stopping = false;

  const apply = async (action, data) => (await store.mutate(async (state) => {
    const pending = action === 'codex.claim' && state.codexRuns.find((item) => item.id === data.id && item.status === 'queued');
    const handoff = pending && state.handoffs.find((item) => item.id === pending.handoffId);
    const checked = await verifyPrerequisiteFiles(state, handoff?.planningContext?.dependencyCandidates, verifiedFiles);
    const verifiedAttachmentIds = checked.get(pending?.continuation?.sourceCandidateId);
    return applyAction(state, action, data, { name: 'codex_worker' }, { codexEnabled: enabled, verifiedAttachmentIds });
  })).result;

  async function perform(controller) {
    const state = await store.read();
    if (stopping || state.codexRuns.some((run) => ['running', 'cancelling'].includes(run.status) || run.uncertain)) return;
    const pending = state.codexRuns.find((run) => run.status === 'queued');
    if (!pending) return;
    controller.id = pending.id;
    let claim;
    try {
      claim = await apply('codex.claim', { id: pending.id });
    } catch (error) {
      if (error.statusCode !== 409) throw error;
      try { await apply('codex.reject', { id: pending.id, reason: error.message }); }
      catch (rejected) { if (rejected.statusCode !== 409) throw rejected; }
      return;
    }

    const { run, task, handoff, grant } = claim;
    const signal = controller.abort.signal;
    const identity = { id: run.id, attempt: run.attempt };
    const onStep = (details) => apply('codex.step', { ...identity, ...details });
    const findDelivery = async () => managedDelivery(await store.read(), run);
    const findPersistedReceipt = async (repair) => currentManagedReceipt(await store.read(), run, grant.id, repair);
    try {
      signal.throwIfAborted();
      if (!run.plan) run.plan = await executor.inspect(handoff, { task, signal });
      await onStep({ phase: 'preflight', plan: run.plan });
      const verification = await executor.execute({ run, handoff, grant, signal, onStep, findDelivery, findPersistedReceipt });
      signal.throwIfAborted();
      await apply('codex.finish', { ...identity, verification });
    } catch (error) {
      const persisted = (await store.read()).codexRuns.find((item) => item.id === run.id);
      const uncertain = error.uncertain === true || !await executor.verifyStopped(persisted).catch(() => false);
      const reason = signal.aborted ? '已停止。恢复时会先检查交接回执和工作区。' :
        error.statusCode && error.statusCode < 500 ? error.message :
          error.name === 'CodexRunError' ? error.message : '本机执行未完成，请核对最新回执和工作区。';
      try { await apply('codex.fail', { ...identity, uncertain, reason }); }
      catch (updateError) { if (updateError.statusCode !== 409) throw updateError; }
    }
  }

  function tick() {
    if (!enabled || stopping) return Promise.resolve();
    if (active) return active.promise;
    const controller = { id: null, abort: new AbortController() };
    active = controller;
    controller.promise = perform(controller).finally(() => { active = null; });
    return controller.promise;
  }

  function cancel(id) {
    if (active?.id === id) active.abort.abort();
  }

  return {
    enabled,
    tick,
    cancel,
    async verifyStopped(run) { return Boolean(enabled && await executor.verifyStopped(run)); },
    start() {
      if (!enabled || timer) return;
      timer = setInterval(() => { void tick().catch(onError); }, 1000);
      timer.unref();
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      const current = active;
      current?.abort.abort();
      await current?.promise.catch(onError);
    },
  };
}
