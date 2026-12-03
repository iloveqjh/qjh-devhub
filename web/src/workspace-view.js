const actionStages = {
  owner_decision: { order: -1, label: '需要你决定', action: '查看并答复', tone: 'amber' },
  ready_for_review: { order: 0, label: '待你验收', action: '去验收', tone: 'amber' },
  scope_hold: { order: 1, label: '任务范围已变更', action: '确认新范围', tone: 'red' },
  blocked: { order: 2, label: '有问题待处理', action: '处理问题', tone: 'red' },
  needs_changes: { order: 3, label: '待修改', action: '调整任务', tone: 'amber' },
  dependency_changed: { order: 4, label: '前置结果已变更', action: '更新任务', tone: 'amber' },
  missing_evidence: { order: 5, label: '待补验收证据', action: '补齐证据', tone: 'amber' },
  reported: { order: 6, label: '已收到结果', action: '查看结果', tone: 'blue' },
  ready_to_handoff: { order: 7, label: '可交给 AI', action: '交给 AI', tone: 'blue' },
  draft: { order: 8, label: '待确认要求', action: '确认任务', tone: 'neutral' },
}

export function taskProgress(view, run, awaitingVerification) {
  if (view.boundaryIssue && view.stage !== 'scope_hold') return { group: 'action', order: 4, label: '待确定功能或范围', action: '处理范围', tone: 'amber' }
  if (view.stage === 'accepted') return { group: 'done', label: '已验收', action: '查看验收', tone: 'green' }
  if (view.stage === 'dependency_wait') return { group: 'waiting', label: '等待前置任务', action: '查看前置任务', tone: 'neutral' }
  if (['reported', 'waiting', 'ready_to_handoff'].includes(view.stage)) {
    if (run?.status === 'queued') return { group: 'waiting', label: 'Codex 正在排队', action: '查看运行', tone: 'blue' }
    if (run?.status === 'cancelling') return { group: 'waiting', label: '正在停止 Codex', action: '查看运行', tone: 'amber' }
    if (run?.status === 'running') return {
      group: 'waiting',
      label: run.phase === 'verifying' || awaitingVerification ? 'QJH DevHub 正在核对结果' : 'Codex 正在运行',
      action: '查看运行',
      tone: 'blue',
    }
    if (run?.uncertain || ['failed', 'interrupted', 'cancelled'].includes(run?.status)) {
      return { group: 'action', order: 2, label: '运行待处理', action: '查看运行', tone: 'amber' }
    }
    if (awaitingVerification) return { group: 'waiting', label: '等待 QJH DevHub 核对结果', action: '查看运行', tone: 'blue' }
  }
  if (view.stage === 'waiting') {
    if (view.latestDirection) return { group: 'waiting', label: '已收到 AI 进展说明', action: '查看 AI 进展', tone: 'blue' }
    if (view.handoffRead) return { group: 'waiting', label: 'AI 已读取，等待回传', action: '查看交接', tone: 'blue' }
    return { group: 'action', order: 7, label: '任务说明已准备', action: '打开任务说明', tone: 'blue' }
  }
  return { group: 'action', ...actionStages[view.stage] }
}

export function projectProgress(view) {
  if (view?.planning?.requiredCount) {
    return { done: view.planning.acceptedCount, total: view.planning.requiredCount, scope: '计划内必需任务', label: '项必需任务已验收' }
  }
  return { done: view?.acceptedCount ?? 0, total: view?.taskCount ?? 0, scope: '已登记任务', label: '项任务已验收' }
}

export function sortProjectActions(entries) {
  const planRank = entry => entry.view.planningRequired === true ? 0 : entry.view.planningRequired === false ? 1 : 2
  return entries.filter(entry => entry.progress.group === 'action').sort((left, right) =>
    Number(Boolean(right.view.ownerDecision)) - Number(Boolean(left.view.ownerDecision)) ||
    planRank(left) - planRank(right) || left.progress.order - right.progress.order)
}
