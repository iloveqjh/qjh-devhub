import { hasUnconfirmedIntakeWriter } from './intake.mjs';

const stoppedMessage = '请先停止受管运行或本机模型运行，确认已停止后再暂停或归档。';
const changeError = (message, statusCode = 409) => { throw Object.assign(new Error(message), { statusCode }); };

export function assertActiveProject(project) {
  if (project?.activity === 'archived') changeError('项目已归档，请先恢复项目。');
}

export function assertActiveTask(state, task) {
  assertActiveProject(state.projects.find(project => project.id === task.projectId));
  if (task.activity && task.activity !== 'active') changeError('任务已暂停或归档，请先恢复任务。');
}

export function currentHandoffEpoch(task, handoff) {
  return (handoff.handoffEpoch ?? 0) === (task.handoffEpoch ?? 0);
}

export function assertActiveHandoff(state, task, handoff) {
  assertActiveTask(state, task);
  if (!currentHandoffEpoch(task, handoff)) changeError('这份交接已经关闭，请使用恢复后新建的交接。');
}

export function hasUnsettledWork(state, taskIds) {
  return state.codexRuns.some(run => (taskIds.has(run.taskId) || taskIds.has(run.continuation?.sourceTaskId)) &&
    (run.uncertain || ['queued', 'running', 'cancelling'].includes(run.status))) ||
    state.runs.some(run => taskIds.has(run.taskId) &&
      (run.capacityUnconfirmed || ['awaiting_approval', 'queued', 'running'].includes(run.status))) ||
    intakeWriterForTasks(state, taskIds);
}

function intakeWriterForTasks(state, taskIds) {
  return hasUnconfirmedIntakeWriter(state, (dispatch) => taskIds.has(dispatch.binding.taskId));
}

function checkManagementRevision(item, data) {
  if (data.expectedManagementRevision !== (item.managementRevision ?? 0)) changeError('管理状态已更新，请刷新后重试。');
}

export function renameProject(project, data, name) {
  assertActiveProject(project);
  checkManagementRevision(project, data);
  if (project.name !== name) {
    (project.nameHistory ??= []).push({ name: project.name, at: new Date().toISOString() });
    project.name = name;
    project.managementRevision = (project.managementRevision ?? 0) + 1;
  }
  return project;
}

export function setActivity(state, record, data, kind) {
  const project = kind === 'project';
  const next = data.activity;
  if (!['active', 'archived', ...(project ? [] : ['paused'])].includes(next)) changeError('管理状态无效。', 400);
  if (!project) {
    assertActiveProject(state.projects.find(row => row.id === record.projectId));
    if (data.expectedRevision !== record.revision) changeError('任务修订已更新，请刷新后重试。');
  }
  checkManagementRevision(record, data);
  if ((record.activity ?? 'active') === next) return record;
  if ((project ? record : state.projects.find(row => row.id === record.projectId))?.onboardingExample) {
    changeError('起步示例保留供反复练习，请在自己的项目中管理任务。');
  }
  if (next !== 'active') {
    const tasks = project ? state.tasks.filter(task => task.projectId === record.id) : [record];
    const ids = new Set(tasks.map(task => task.id));
    if (intakeWriterForTasks(state, ids)) changeError('项目主控尚未确认退出原写入进程。请在真实交付试点查看恢复记录。');
    if (hasUnsettledWork(state, ids)) changeError(stoppedMessage);
    const handoffs = new Set(state.handoffs.filter(item => ids.has(item.taskId)).map(item => item.id));
    for (const grant of state.grants) if (handoffs.has(grant.handoffId)) grant.revokedAt ??= new Date().toISOString();
    for (const task of tasks) task.handoffEpoch = (task.handoffEpoch ?? 0) + 1;
    for (const run of state.codexRuns) {
      const nextRun = run.followThrough;
      const linked = nextRun?.runId && state.codexRuns.find(row => row.id === nextRun.runId);
      if ((nextRun?.status === 'awaiting_acceptance' || (nextRun?.status === 'queued' && linked?.status !== 'succeeded')) &&
          (ids.has(run.taskId) || ids.has(nextRun.taskId))) {
        Object.assign(nextRun, { status: 'blocked', reason: '项目或任务已暂停或归档，接续授权已关闭。' });
      }
    }
  }
  const at = new Date().toISOString();
  (record.activityHistory ??= []).push({ from: record.activity ?? 'active', to: next, at });
  record.activity = next;
  record.managementRevision = (record.managementRevision ?? 0) + 1;
  return record;
}

export function validateProjectManagement(state, version) {
  const invalid = () => { throw new Error('备份中的项目或任务管理状态无效。'); };
  function checkRecord(record, allowed) {
    if (record.activity !== undefined && (!allowed.includes(record.activity) || version < 7)) invalid();
    if (record.managementRevision !== undefined && (!Number.isSafeInteger(record.managementRevision) || record.managementRevision < 1 || version < 7)) invalid();
    if (record.activityHistory !== undefined) {
      if (version < 7 || !Array.isArray(record.activityHistory)) invalid();
      let previous = 'active';
      for (const event of record.activityHistory) {
        if (!event || event.from !== previous || !allowed.includes(event.to) || !Number.isFinite(Date.parse(event.at))) invalid();
        previous = event.to;
      }
      if (record.activity !== previous) invalid();
    }
  }
  for (const project of state.projects) {
    checkRecord(project, ['active', 'archived']);
    if (project.nameHistory !== undefined && (version < 7 || !Array.isArray(project.nameHistory) ||
      project.nameHistory.some(entry => !entry || typeof entry.name !== 'string' || !Number.isFinite(Date.parse(entry.at))))) invalid();
  }
  for (const task of state.tasks) checkRecord(task, ['active', 'paused', 'archived']);
  for (const record of [...state.tasks, ...state.handoffs, ...state.codexRuns]) {
    if (record.handoffEpoch !== undefined && (version < 7 || !Number.isSafeInteger(record.handoffEpoch) || record.handoffEpoch < 1)) invalid();
  }
  const taskById = new Map(state.tasks.map(item => [item.id, item]));
  if (state.handoffs.some(item => (item.handoffEpoch ?? 0) > (taskById.get(item.taskId)?.handoffEpoch ?? 0))) invalid();
}
