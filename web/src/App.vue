<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import BrandName from './BrandName.vue'
import ActionForm from './ActionForm.vue'
import CodeMap from './CodeMap.vue'
import ManagedCodex from './ManagedCodex.vue'
import ProjectPlan from './ProjectPlan.vue'
import WorkflowPanel from './WorkflowPanel.vue'
import TaskChecks from './TaskChecks.vue'
import HomeOverview from './HomeOverview.vue'
import AiConnectionHelp from './AiConnectionHelp.vue'
import { parseManualDelivery } from '../../src/delivery-json.mjs'
import { handoffWorkOrder, localFileArtifact, localFileDelivery, manualHandoffInstructions } from './handoff-view'
import { projectProgress, sortProjectActions, taskProgress } from './workspace-view'

const navigation = [
  { id: 'overview', label: '首页', icon: 'overview' },
  { id: 'projects', label: '我的项目', icon: 'project' },
  { id: 'ideas', label: '想法与实验', icon: 'idea' },
  { id: 'business', label: '客户与交付', icon: 'business' },
]
const primaryNavigation = navigation.slice(0, 2)
const moreNavigation = navigation.slice(2)
const projectSections = [
  { id: 'tasks', path: '', label: '任务', icon: 'queue' },
  { id: 'map', path: '~map', label: '功能地图', icon: 'overview' },
  { id: 'planning', path: 'planning', label: '项目计划', icon: 'calendar' },
  { id: 'records', path: '~records', label: '资料与发布', icon: 'file' },
]
const statusNames = {
  inbox: '待整理', researching: '验证中', ready: '可立项', paused: '已暂停', archived: '已归档', promoted: '已立项',
  discovery: '调研中', engaged: '交付中', draft: '草稿', confirmed: '已确认', handed_off: '已交接',
  delivered: '已交付', accepted: '已验收', returned: '已退回', needs_changes: '待修改',
  insufficient: '证据不足', blocked: '有阻碍', awaiting_approval: '待批准', queued: '排队中',
  running: '运行中', succeeded: '运行完成', failed: '失败', interrupted: '已中断', cancelled: '已取消',
  stale: '已失效', expired: '已过期', pass: '通过', fail: '未通过', pending: '待复查',
  support: '支持假设', contradict: '不支持', inconclusive: '待验证',
  acceptance: '客户验收', handover: '交接记录', payment: '实际到账',
}
const statusColors = {
  ready: 'blue', confirmed: 'blue', researching: 'blue', discovery: 'blue', engaged: 'blue', handed_off: 'blue',
  promoted: 'green', accepted: 'green', succeeded: 'green', pass: 'green', support: 'green',
  blocked: 'red', failed: 'red', fail: 'red', contradict: 'red', returned: 'red', stale: 'red',
  insufficient: 'amber', awaiting_approval: 'amber', running: 'blue', queued: 'amber',
  scope_hold: 'red', ready_to_handoff: 'blue', waiting: 'blue', reported: 'blue', missing_evidence: 'amber',
  ready_for_review: 'amber', needs_changes: 'red', dependency_wait: 'amber', dependency_changed: 'amber',
}
const managedEvidenceSource = 'local_codex_verifier'
const managedEvidenceEnvironment = 'windows-mxc'
const evidenceSourceLabels = { owner_observation: '人工观察', local_check: '合成内置检查', [managedEvidenceSource]: 'QJH DevHub 受管测试' }
const resumableCodexStates = new Set(['interrupted', 'failed', 'cancelled'])
const ideaGoals = [
  { value: 'self-use', label: '个人使用' },
  { value: 'learning', label: '学习探索' },
  { value: 'open-source', label: '开源发布' },
  { value: 'commercial', label: '探索商业机会' },
]
const lists = ['ideas', 'experiments', 'opportunities', 'engagements', 'projects', 'tasks', 'deliveries', 'candidates', 'evidence', 'runs', 'codexRuns', 'audit', 'handoffs', 'grants', 'releases', 'memory', 'attachments', 'releaseSummary', 'features', 'codeLinks', 'directionReports', 'corrections']
const connectionError = '无法连接本地 QJH DevHub。请检查服务是否已启动。'
const data = ref({ ...Object.fromEntries(lists.map(key => [key, []])), modelEnabled: false, codexEnabled: false, workflow: { projects: [], tasks: [] } })
const route = ref(readRoute())
const auth = ref('loading')
const ownerCode = ref('')
const loginError = ref('')
const globalError = ref('')
const mobileMenu = ref(false)
const menuButton = ref(null)
const drawer = ref(null)
const mobileLayout = window.matchMedia('(max-width: 825px)')
const notice = ref('')
const form = ref(null)
const formError = ref('')
const matchedFileIds = new Set()
const busy = ref(false)
const memoryQuery = ref('')
const taskQuery = ref('')
const taskPageSize = 12
const taskLimits = ref({})
let poll
let pollActive = false
let stateRequest = 0
let noticeTimeout
let lastTrigger

const selectedPage = computed(() => navigation.find(item => item.id === route.value.page) || navigation[0])
const project = computed(() => data.value.projects.find(item => item.id === route.value.id))
const task = computed(() => data.value.tasks.find(item => item.id === route.value.id))
const taskProject = computed(() => data.value.projects.find(item => item.id === task.value?.projectId))
const seededProjectIds = computed(() => new Set(data.value.audit.filter(event =>
  event.action === 'project.create' && event.actor === 'demo_seed').map(event => event.target)))
const archivedProjects = computed(() => data.value.projects.filter(item => item.activity === 'archived'))
const personalProjects = computed(() => data.value.projects.filter(item => !item.onboardingExample && !seededProjectIds.value.has(item.id) && item.activity !== 'archived'))
const projectArchived = computed(() => project.value?.activity === 'archived')
const taskInactive = computed(() => taskProject.value?.activity === 'archived' || Boolean(task.value?.activity && task.value.activity !== 'active'))
const taskAvailability = item => item.activity === 'paused' ? '已暂停' : item.activity === 'archived' ? '已归档' : '进行中'
const sampleProjects = computed(() => data.value.projects.filter(item => item.activity !== 'archived' && (item.onboardingExample || seededProjectIds.value.has(item.id))))
const exampleProject = computed(() => data.value.projects.find(item => item.onboardingExample?.kind === 'devhub-onboarding-bills-v1'))
const exampleTask = computed(() => {
  const example = taskProject.value?.onboardingExample
  return Boolean(example && task.value?.id === example.taskId && task.value.revision === example.revision)
})
const featuresById = computed(() => new Map(data.value.features.map(item => [item.id, item])))
const taskFeature = computed(() => featuresById.value.get(task.value?.featureId))
const parentFeatures = computed(() => new Set(data.value.features.map(item => item.parentId)))
const isAssignableFeature = item => item?.kind === 'feature' && !parentFeatures.value.has(item.id)
const taskFeatureOptions = computed(() => data.value.features.filter(item => item.projectId === task.value?.projectId &&
  (taskProject.value?.structureMode !== 'modular' || isAssignableFeature(item))))
const sourceEngagement = computed(() => data.value.engagements.find(item => item.id === task.value?.engagementId))
const idea = computed(() => data.value.ideas.find(item => item.id === route.value.id))
const opportunity = computed(() => data.value.opportunities.find(item => item.id === route.value.id))
const engagement = computed(() => data.value.engagements.find(item => item.id === opportunity.value?.engagementId || item.opportunityId === opportunity.value?.id))
const taskHandoffs = computed(() => data.value.handoffs.filter(item => item.taskId === task.value?.id))
const taskDeliveries = computed(() => data.value.deliveries.filter(item => item.taskId === task.value?.id))
const taskCandidates = computed(() => data.value.candidates.filter(item => item.taskId === task.value?.id))
const taskRuns = computed(() => data.value.runs.filter(item => item.taskId === task.value?.id))
const taskCodexRuns = computed(() => data.value.codexRuns.filter(item => item.taskId === task.value?.id))
const projectTasks = computed(() => data.value.tasks.filter(item => item.projectId === project.value?.id))
const inactiveTasks = computed(() => projectTasks.value.filter(item => item.activity && item.activity !== 'active'))
const workflowByTask = computed(() => new Map(data.value.workflow.tasks.map(item => [item.taskId, item])))
const taskWorkflow = computed(() => workflowByTask.value.get(task.value?.id))
const projectEntries = computed(() => new Map(data.value.workflow.projects.map(item => [item.projectId, item])))
const projectWorkflow = computed(() => projectEntries.value.get(project.value?.id))
const workspaceTasks = computed(() => {
  const runs = new Map(data.value.codexRuns.map(run => [`${run.taskId}:${run.revision}`, run]))
  return new Map(data.value.tasks.flatMap(item => {
    const view = workflowByTask.value.get(item.id)
    if (!view || view.revision !== item.revision || view.projectId !== item.projectId || view.activity !== 'active') return []
    const run = runs.get(`${item.id}:${item.revision}`)
    const currentRun = run && (run.handoffEpoch ?? 0) === (item.handoffEpoch ?? 0) && !run.replaceable ? run : null
    return [[item.id, { task: item, view, progress: taskProgress(view, currentRun, workflowDeliveryPending(view)) }]]
  }))
})
const projectTaskEntries = computed(() => projectTasks.value.map(item => workspaceTasks.value.get(item.id)).filter(Boolean))
const projectActions = computed(() => sortProjectActions(projectTaskEntries.value))
const taskSearchQuery = computed(() => taskQuery.value.trim().toLowerCase())
const taskHistoryHits = computed(() => {
  const query = taskSearchQuery.value
  const hits = new Map()
  if (!query || !project.value) return hits
  const collect = (taskId, values) => {
    if (hits.has(taskId)) return
    for (const value of values) {
      const index = value?.toLowerCase().indexOf(query) ?? -1
      if (index < 0) continue
      const start = Math.max(0, index - 23)
      const end = Math.min(value.length, index + query.length + 28)
      hits.set(taskId, (start ? '…' : '') + value.slice(start, end) + (end < value.length ? '…' : ''))
      break
    }
  }
  const belongs = item => item.projectId === project.value.id
  for (const item of data.value.deliveries.slice().reverse().filter(belongs)) collect(item.taskId, [item.summary, item.artifact?.label, item.artifact?.commit])
  for (const item of data.value.candidates.slice().reverse().filter(belongs)) collect(item.taskId, item.decisions.slice().reverse().map(entry => entry.reason))
  return hits
})
const matchingTaskIds = computed(() => {
  const query = taskSearchQuery.value
  if (!query) return null
  return new Set(projectTasks.value.filter(item => [item.title, featureLabel(featuresById.value.get(item.featureId)), item.workScope,
    workflowByTask.value.get(item.id)?.label, ...(item.criteria ?? [])].some(value => value?.toLowerCase().includes(query)) ||
    taskHistoryHits.value.has(item.id)).map(item => item.id))
})
const matchingInactive = computed(() => inactiveTasks.value.filter(task => !matchingTaskIds.value || matchingTaskIds.value.has(task.id)))
const projectTaskGroups = computed(() => [
  { label: '待处理', entries: projectActions.value },
  { label: '等待中', entries: projectTaskEntries.value.filter(entry => entry.progress.group === 'waiting') },
  { label: '已验收', entries: projectTaskEntries.value.filter(entry => entry.progress.group === 'done') },
].map(group => {
  const entries = group.entries.filter(entry => !matchingTaskIds.value || matchingTaskIds.value.has(entry.task.id))
  return { label: group.label, count: entries.length, entries: entries.slice(0, taskLimits.value[group.label] ?? taskPageSize) }
}).filter(group => group.count))
watch([taskQuery, () => project.value?.id], () => { taskLimits.value = {} })
watch(() => project.value?.id, () => { taskQuery.value = '' })
const projectNext = computed(() => projectActions.value[0])
const projectCounts = computed(() => projectProgress(projectWorkflow.value))
const featuredTaskId = computed(() => project.value?.onboardingExample?.taskId ?? projectNext.value?.task.id)
const projectSection = computed(() => {
  const focus = route.value.focus
  if (!focus) return 'tasks'
  return projectSections.find(section => section.path === focus)?.id ?? 'map'
})
const selectedFeature = computed(() => projectSection.value === 'map' && route.value.focus !== '~map' ? route.value.focus : '')
const currentHandoff = computed(() => taskHandoffs.value.find(item => item.id === taskWorkflow.value?.handoffId && item.revision === task.value?.revision))
const canSimulate = computed(() => Boolean(exampleTask.value && !taskBlocked.value && ['ready_to_handoff', 'waiting'].includes(taskWorkflow.value?.stage)))
const handoffInstructions = computed(() => currentHandoff.value && !taskBlocked.value ? manualHandoffInstructions(currentHandoff.value) : '')
const latestManagedRun = computed(() => taskCodexRuns.value.findLast(item => item.revision === task.value?.revision &&
  ((item.handoffEpoch ?? 0) === (task.value.handoffEpoch ?? 0) || item.candidateId && item.candidateId === task.value.currentCandidateId)))
const managedRun = computed(() => latestManagedRun.value?.replaceable === true ? null : latestManagedRun.value)
const checksBeforeCandidate = computed(() => taskWorkflow.value?.candidateId ? [] :
  (taskWorkflow.value?.checks ?? []).filter(check => check.source === managedEvidenceSource))
const remainingCriteria = computed(() => {
  const shownChecks = journeyStep.value === 2 && taskWorkflow.value?.candidateId
    ? taskWorkflow.value.checks : checksBeforeCandidate.value
  return (task.value?.criteria ?? []).filter(criterion => !shownChecks?.some(check => check.criterion === criterion))
})
const managedCorrectionRequired = computed(() => Boolean(managedRun.value && (taskWorkflow.value?.checks ?? []).some(check =>
  check.source === managedEvidenceSource && check.nextAction === 'correct' && (!check.runId || check.runId === managedRun.value.id))))
const followThroughTask = computed(() => data.value.tasks.find(item => item.id === managedRun.value?.followThrough?.taskId && item.projectId === task.value?.projectId))
const uncertainRun = computed(() => data.value.codexRuns.find(item => item.uncertain))
const blockingCodexTask = computed(() => data.value.tasks.find(item => item.id === uncertainRun.value?.taskId && item.id !== task.value?.id))
const taskBlocked = computed(() => Boolean(task.value?.scopeHold || taskWorkflow.value?.unmetDependencyIds?.length ||
  taskWorkflow.value?.stage === 'dependency_changed' || taskWorkflow.value?.boundaryIssue))
const canStartManaged = computed(() => Boolean(data.value.codexEnabled && task.value && !taskProject.value?.onboardingExample && !taskBlocked.value && !managedRun.value && !uncertainRun.value &&
  ['ready_to_handoff', 'waiting'].includes(taskWorkflow.value?.stage) && !taskWorkflow.value?.deliveryId))
const taskPlanPlacements = computed(() => {
  if (!task.value) return []
  const projectView = data.value.workflow.projects.find(item => item.projectId === task.value.projectId)
  return projectView?.planning?.milestones.flatMap(milestone => milestone.tasks) || []
})
const successorOptions = computed(() => taskPlanPlacements.value.filter(item => item.dependsOn.includes(task.value.id) &&
  item.unmetDependencyIds.every(id => id === task.value.id)).flatMap(item => {
  const next = data.value.tasks.find(entry => entry.id === item.taskId && entry.projectId === task.value.projectId)
  if (!next || (next.activity && next.activity !== 'active') || !['confirmed', 'handed_off'].includes(next.status) || next.scopeHold ||
      data.value.codexRuns.some(run => run.taskId === next.id && run.revision === next.revision && (run.handoffEpoch ?? 0) === (next.handoffEpoch ?? 0))) return []
  return [{ value: next.id, label: next.title }]
}))
const nextEligibleTask = computed(() => {
  if (taskWorkflow.value?.stage !== 'accepted') return null
  const ready = taskPlanPlacements.value.filter(item => item.ready && !item.activity && item.stage === 'ready_to_handoff')
  const next = ready.find(item => item.dependsOn.includes(task.value.id)) || ready.find(item => item.required)
  return data.value.tasks.find(item => item.id === next?.taskId && item.projectId === task.value.projectId) || null
})
const canCorrect = computed(() => Boolean(task.value && task.value.status !== 'inbox' && !taskBlocked.value))
const directionHistory = computed(() => {
  if (!task.value) return []
  const { id, projectId } = task.value
  return [
    ...data.value.directionReports.filter(item => item.taskId === id && item.projectId === projectId && item.id !== taskWorkflow.value?.latestDirection?.id),
    ...data.value.corrections.filter(item => item.taskId === id && item.projectId === projectId && item.id !== taskWorkflow.value?.latestCorrection?.id)
      .map(item => ({ ...item, kind: 'correction' })),
  ].sort((first, second) => second.createdAt.localeCompare(first.createdAt))
})
const projectOptions = computed(() => data.value.projects.filter(item => item.activity !== 'archived').map(item => ({ value: item.id, label: item.name })))
const projectMemory = computed(() => data.value.memory.filter(item => item.projectId === project.value?.id &&
  [item.title, item.notes, item.source].some(text => text.toLowerCase().includes(memoryQuery.value.trim().toLowerCase()))).slice().reverse())
const shareableMemory = computed(() => data.value.memory.filter(item => item.projectId === task.value?.projectId &&
  item.shareInHandoff && !item.supersededBy && (!item.validUntil || new Date(item.validUntil) >= new Date())))
const memoryKinds = [{ value: 'note', label: '项目资料' }, { value: 'decision', label: '已记录的决定' }, { value: 'observation', label: '观察记录' }]
const releaseKinds = [{ value: 'published', label: '观察到发布' }, { value: 'reverted', label: '观察到回滚' }, { value: 'observed', label: '记录现象' }]
const releaseLabel = kind => kind === 'conflict' ? '观察冲突' : (releaseKinds.find(item => item.value === kind)?.label || '发布观察')
const releaseClock = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
const candidateRefs = computed(() => new Map(data.value.candidates.map(item => [item.id, item])))
const environmentRecords = computed(() => {
  const id = project.value?.id
  const events = data.value.releases.filter(item => item.projectId === id)
    .sort((a, b) => (b.observedAt ?? b.createdAt).localeCompare(a.observedAt ?? a.createdAt))
  return data.value.releaseSummary.filter(item => item.projectId === id).map(summary => {
    const rows = events.filter(item => item.environment === summary.environment)
    const deployment = new Set(summary.deployment?.observationIds)
    const observation = new Set(summary.observation?.observationIds)
    const history = rows.filter(item => !deployment.has(item.id) && !observation.has(item.id))
    return { environment: summary.environment, groups: [
      { label: '最近发布或回滚', rows: rows.filter(item => deployment.has(item.id)), conflict: summary.deployment?.outcome === 'conflict' },
      ...(observation.size ? [{ label: '最近现象', rows: rows.filter(item => observation.has(item.id)), conflict: summary.observation?.outcome === 'conflict' }] : []),
      ...(history.length ? [{ label: `历史观察（${history.length}）`, rows: history, history: true }] : []),
    ] }
  })
})
const journeySteps = ['写清任务', '交给 AI', '核对结果']
const journeyStep = computed(() => {
  const stage = taskWorkflow.value?.stage
  if (stage === 'accepted') return 3
  if (['reported', 'missing_evidence', 'blocked', 'ready_for_review'].includes(stage)) return 2
  return ['ready_to_handoff', 'waiting'].includes(stage) ? 1 : 0
})
const taskReviewDeliveryId = computed(() =>
  taskCandidates.value.find(candidate => candidate.id === taskWorkflow.value?.candidateId)?.deliveryId ?? taskWorkflow.value?.deliveryId)
const aiConnection = ref(null)
const copiedHandoffId = ref('')
function markInstructionsCopied() {
  copiedHandoffId.value = currentHandoff.value?.id || ''
}
const taskNextAction = computed(() => {
  const view = taskWorkflow.value
  if (!view) return null
  if (!task.value.scopeHold) {
    if (view.boundaryIssue === 'leaf' || view.boundaryIssue === 'scope') return {
      label: taskFeatureOptions.value.length ? '确定这次只做什么' : '去功能地图拆分',
      text: view.boundaryIssue === 'leaf' ? '先选一项可以单独验收的功能。' : '写清这次只改什么，再交给 AI。',
      run: chooseTaskFeature,
    }
    if (view.boundaryIssue === 'integration') return {
      label: '设置联调前置', text: '在项目计划里加上至少两个不同功能的前置任务，然后生效计划。',
      run: () => navigate('projects', 'project', task.value.projectId, 'planning'),
    }
    if (view.boundaryIssue === 'changed') return {
      label: '确认新修订', text: '功能边界已变化。请核对要求后生成新的任务说明。',
      run: confirmTask,
    }
  }
  if (view.stage === 'draft' && !task.value.criteria.length) {
    return { label: '补完成标准', text: '写一项你能亲自检查的结果，就可以交给 AI。', run: confirmTask }
  }
  if (exampleTask.value && view.stage === 'needs_changes') return {
    label: '重新模拟交付', text: '沿用示例要求，生成新一轮检查供你验收。',
    run: async () => {
      const result = await quick('onboarding.retryExample', { taskId: task.value.id, expectedRevision: task.value.revision })
      if (result) { await nextTick(); focusPanel(`candidate-${result.candidateId}`) }
    },
  }
  if (view.stage === 'needs_changes' && currentHandoff.value) {
    return { label: '确认修改要求', run: correctTask }
  }
  if (view.stage === 'accepted') {
    if (exampleTask.value) return { label: '创建自己的项目', run: createProject }
    const next = nextEligibleTask.value
    if (next) return { label: '打开下一项任务', text: next.title, run: () => navigate('projects', 'task', next.id) }
    return { label: '返回项目', run: () => navigate('projects', 'project', task.value.projectId) }
  }
  const newer = view.candidateId && !taskBlocked.value && taskDeliveries.value.findLast(isUnselectedReport)
  if (newer && !['accepted', 'needs_changes'].includes(task.value.status)) return {
    label: '查看新回报', text: '收到新回报，当前仍在核对原先选中的版本。',
    run: () => focusPanel(`delivery-${newer.id}`),
  }
  if (view.nextTarget !== 'handoff') return null
  if (canSimulate.value) return { label: '模拟 AI 交付', text: '本机模拟，无需连接 AI。', run: simulateExample }
  if (managedRun.value) return { label: '查看 Codex 运行', run: () => focusPanel('managed-codex') }
  if (currentHandoff.value && (view.latestDirection || view.handoffRead)) {
    return { label: '带回 AI 的结果', run: () => submitDelivery(currentHandoff.value) }
  }
  const previousHandoffId = view.latestCorrection?.previousHandoffId
  if (canStartManaged.value && previousHandoffId && taskCodexRuns.value.some(run => run.handoffId === previousHandoffId)) {
    return { label: '重新启动 Codex', run: startManagedCodex }
  }
  if (currentHandoff.value && previousHandoffId && data.value.grants.some(grant => grant.handoffId === previousHandoffId && !grant.codexRunId)) {
    const hasActiveGrant = data.value.grants.some(grant => grant.handoffId === currentHandoff.value.id &&
      !grant.codexRunId && !grant.revokedAt && Date.parse(grant.expiresAt) > Date.now())
    if (!hasActiveGrant) {
      return { label: '生成新的 AI 授权', text: '旧授权已失效。', run: () => createGrant(currentHandoff.value) }
    }
    return { label: '查看交接授权', text: '用新授权连接外部 AI。', run: () => focusPanel('task-handoff') }
  }
  if (!currentHandoff.value && !canStartManaged.value) {
    return { label: '准备任务说明', run: createHandoff }
  }
  if (currentHandoff.value && !canStartManaged.value) {
    if (copiedHandoffId.value === currentHandoff.value.id) {
      return { label: '带回 AI 的结果', run: () => submitDelivery(currentHandoff.value) }
    }
    return { label: '把说明复制给 AI', run: () => {
      focusPanel('task-connection')
      aiConnection.value?.copyInstructions()
    } }
  }
  return {
    label: currentHandoff.value ? '打开任务说明' : '交给 AI',
    run: () => focusPanel('task-connection'),
  }
})

function readRoute() {
  const [page = 'overview', kind = '', id = '', focus = ''] = window.location.hash.slice(1).split('/')
  return { page: page || 'overview', kind, id, focus }
}
function onHashChange() {
  route.value = readRoute()
  mobileMenu.value = false
  memoryQuery.value = ''
  window.scrollTo({ top: 0 })
}
function navigate(page, kind, id, focus) {
  window.location.hash = [page, kind, id, focus].filter(Boolean).join('/')
}
watch(mobileMenu, async open => {
  await nextTick()
  if (open) (drawer.value?.querySelector('a[aria-current="page"]') || drawer.value?.querySelector('.brand'))?.focus()
  else if (mobileLayout.matches) menuButton.value?.focus()
})
function onDrawerKey(event) {
  if (!mobileMenu.value) return
  if (event.key === 'Escape') { mobileMenu.value = false; return }
  if (event.key !== 'Tab') return
  const controls = [...drawer.value.querySelectorAll('a, button, summary')].filter(el => el.checkVisibility())
  const from = event.shiftKey ? controls[0] : controls.at(-1)
  if (document.activeElement === from) {
    event.preventDefault()
    const target = event.shiftKey ? controls.at(-1) : controls[0]
    target.focus()
  }
}
function onLayoutChange() { if (!mobileLayout.matches) mobileMenu.value = false }
watch(() => [route.value.focus, project.value?.id], async ([focus, id]) => {
  if (focus !== 'planning' || !id) return
  await nextTick()
  focusPanel('project-planning')
})
watch(() => [route.value.focus, task.value?.id], async ([focus, id]) => {
  if (focus !== 'handoff' || !id) return
  await nextTick()
  focusPanel('task-connection')
})
function formatTime(value) {
  const date = new Date(value)
  return value && !Number.isNaN(+date) ? new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date) : ''
}
function candidateStatus(candidate) {
  return candidate.status === 'pending' ? candidate.gate?.status || 'insufficient' : candidate.status
}
function isCurrentCandidate(candidate) {
  return taskWorkflow.value?.candidateId === candidate.id
}
function candidateChecks(candidate) {
  if (!isCurrentCandidate(candidate)) return []
  if (taskWorkflow.value?.candidateId === candidate.id && taskWorkflow.value.checks?.length) return taskWorkflow.value.checks
  return candidate.gate?.checks || []
}
function checkRun(check) {
  return taskCodexRuns.value.find(run => run.id === check.runId && run.revision === task.value.revision)
}
function checkEvidence(check, candidate) {
  return candidate && check.evidenceId && data.value.evidence.find(item => item.id === check.evidenceId && item.candidateId === candidate.id)
}
function needsCheckAttachment(check, candidate) {
  const evidence = checkEvidence(check, candidate)
  return evidence && evidence.source !== managedEvidenceSource &&
    task.value.criterionRules?.some(rule => rule.criterion === check.criterion && rule.requiresAttachment) &&
    !data.value.attachments.some(file => file.evidenceId === evidence.id)
}
function checkActionLabel(check, candidate) {
  const current = candidate && isCurrentCandidate(candidate)
  if (current && check.status === 'failed' && check.source === 'local_check' && isExampleFixture(candidate)) return '按这项退回'
  const run = checkRun(check)
  switch (check.nextAction) {
    case 'resume':
      return data.value.codexEnabled && !taskBlocked.value && resumableCodexStates.has(run?.status) ? '复核并恢复运行' : ''
    case 'review':
      if (checkEvidence(check, candidate)) return '查看证据记录'
      return run ? '查看执行记录' : ''
    case 'evidence':
      return current && manualEvidenceCriteria.value.includes(check.criterion) ? '补充人工证据' : ''
    case 'verify':
      if (!current) return ''
      if (needsCheckAttachment(check, candidate)) return '附上所需证据'
      return checkEvidence(check, candidate) ? '重新核验证据' : '查看核验详情'
    case 'correct': return canCorrect.value && !exampleTask.value ? '调整任务方向' : ''
    default: return ''
  }
}
function followCheckAction(check, candidate) {
  const actionLabel = checkActionLabel(check, candidate)
  if (!actionLabel) return
  if (actionLabel === '按这项退回') return decideCandidate(candidate, 'return', check.reason)
  switch (check.nextAction) {
    case 'resume': resumeManagedCodex(checkRun(check)); break
    case 'review':
      focusPanel(checkEvidence(check, candidate) ? `evidence-${check.evidenceId}` : 'managed-codex')
      break
    case 'evidence': addEvidence(candidate, check.criterion); break
    case 'verify':
      if (needsCheckAttachment(check, candidate)) uploadEvidenceAttachment(checkEvidence(check, candidate))
      else if (checkEvidence(check, candidate)) verifyEvidence(candidate)
      else focusPanel(`candidate-${candidate.id}`)
      break
    case 'correct':
      if (currentHandoff.value) correctTask()
      else confirmTask()
      break
  }
}
function managedVerificationPending(delivery) {
  return Boolean(delivery && data.value.codexRuns.some(run => run.handoffId === delivery.handoffId && run.reportId === delivery.reportId && run.status !== 'succeeded'))
}

function isUnselectedReport(delivery) {
  return delivery.id !== taskReviewDeliveryId.value && delivery.handoffId === currentHandoff.value?.id &&
    delivery.artifact && !managedVerificationPending(delivery) && !taskCandidates.value.some(candidate => candidate.deliveryId === delivery.id)
}
function alternateDeliveryLabel(delivery) {
  if (isUnselectedReport(delivery)) return ['accepted', 'needs_changes'].includes(task.value.status) ? '本轮未选用' : '新回报 · 待选择'
  return `历史交付 · 修订 ${delivery.revision}`
}
function deliveryLabel(delivery) {
  const name = delivery.artifact?.label || delivery.summary?.slice(0, 48) || '交付报告'
  const version = delivery.artifact?.commit || delivery.artifact?.sha256
  return version ? name + ' · ' + version.slice(0, 8) : name
}
async function reviewSelectedDelivery(delivery) {
  const candidate = await quick('candidate.create', { deliveryId: delivery.id, expectedCandidateId: task.value.currentCandidateId ?? null }, '已切到这份结果，请核对验收证据')
  if (candidate) {
    await nextTick()
    focusPanel(`candidate-${candidate.id}`)
  }
}
function verifiedManagedDelivery(delivery) {
  return data.value.codexRuns.some(run => run.status === 'succeeded' && run.deliveryId === delivery.id && run.verification?.deliveryId === delivery.id)
}

function workflowDeliveryPending(view) {
  return view?.stage === 'reported' && view.nextTarget !== 'managed' && managedVerificationPending(data.value.deliveries.find(item => item.id === view.deliveryId))
}
function showNotice(message) {
  notice.value = message
  clearTimeout(noticeTimeout)
  noticeTimeout = setTimeout(() => { notice.value = '' }, 4400)
}
function mergeState(state) {
  if (state && typeof state === 'object') data.value = { ...data.value, ...state }
}
async function api(path, body) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DevHub-Request': '1' }, body: JSON.stringify(body) }),
  }).catch(() => { throw new Error(connectionError) })
  const result = await response.json().catch(() => null)
  if (!response.ok) {
    const error = new Error(result?.message || result?.error?.message || (typeof result?.error === 'string' && result.error) || (response.status === 401 ? '请先登录工作区。' : `请求失败（${response.status}）。`))
    error.status = response.status
    error.code = result?.code
    throw error
  }
  return result
}
async function loadState(quiet = false) {
  const request = ++stateRequest
  try {
    const state = await api('/api/state')
    if (stateRequest !== request) return
    mergeState(state)
    auth.value = 'ready'
    if (!quiet || globalError.value === connectionError) globalError.value = ''
  } catch (error) {
    if (stateRequest !== request) return
    if (error.status === 401) auth.value = 'locked'
    else {
      if (!quiet || !globalError.value) globalError.value = connectionError
      if (auth.value !== 'ready') auth.value = 'error'
    }
  }
}
async function login() {
  busy.value = true
  loginError.value = ''
  try {
    await api('/api/session', { code: ownerCode.value.trim() })
    ownerCode.value = ''
    await loadState()
  } catch (error) {
    loginError.value = error.status === 401 ? '请在 QJH DevHub 启动窗口按 Enter 获取新码，再输入一次。' : error.message
  } finally {
    busy.value = false
  }
}
async function action(name, payload, okMessage) {
  ++stateRequest
  const response = await api(`/api/actions/${name}`, payload)
  if (response?.state) mergeState(response.state)
  else await loadState()
  if (okMessage) showNotice(okMessage)
  return response?.result ?? response
}
async function quick(name, payload, okMessage) {
  if (busy.value) return
  busy.value = true
  globalError.value = ''
  try {
    return await action(name, payload, okMessage)
  } catch (error) {
    globalError.value = error.message
    if (error.status === 401) auth.value = 'locked'
  } finally {
    busy.value = false
  }
}
function openForm(title, fields, submit, options = {}) {
  if (!form.value) lastTrigger = document.activeElement
  formError.value = ''
  form.value = { title, fields, submit, ...options }
}
function closeForm() {
  form.value = null
  formError.value = ''
  lastTrigger?.isConnected && lastTrigger.focus()
}
async function submitForm(values) {
  if (busy.value) return
  busy.value = true
  formError.value = ''
  try {
    const { submit, afterSubmit } = form.value
    const result = await submit(values)
    closeForm()
    if (afterSubmit) {
      await nextTick()
      afterSubmit(result)
    }
  } catch (error) {
    formError.value = error.message
    if (error.status === 401) auth.value = 'locked'
  } finally {
    busy.value = false
  }
}
function input(key, label, options = {}) {
  return { key, label, required: true, ...options }
}
function words(key, label, options = {}) {
  return input(key, label, { type: 'textarea', ...options })
}
function select(key, label, options, extra = {}) {
  return input(key, label, { type: 'select', options: options.map(item => typeof item === 'string' ? { value: item, label: statusNames[item] || item } : item), ...extra })
}
const lines = value => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean)

function createIdea() {
  openForm('新建想法', [
    input('title', '一句话描述想法', { placeholder: '例如：为个人相册生成离线索引' }),
    select('goal', '用途', ideaGoals, { value: 'self-use' }),
    words('notes', '场景和现有做法', { required: false }),
  ], async fields => {
    const record = await action('idea.create', fields, '想法已保存')
    navigate('ideas', 'idea', record.id)
  })
}
function updateIdea() {
  const record = idea.value
  openForm('更新想法状态', [
    select('status', '状态', ['inbox', 'researching', 'ready', 'paused', 'archived'], { value: record.status }),
    input('nextAction', '下一步', { value: record.nextAction, required: false }),
    input('revisitOn', '暂停时的复查日期', { type: 'date', value: record.revisitOn, required: false }),
  ], fields => action('idea.update', { id: record.id, expectedRevision: record.revision, ...fields, revisitOn: fields.status === 'paused' ? fields.revisitOn : '' }, '想法已更新'))
}
function createExperiment() {
  openForm('新建实验', [
    words('hypothesis', '待验证的假设'),
    words('method', '实验怎么做'),
    words('threshold', '判断标准'),
  ], fields => action('experiment.create', { ideaId: idea.value.id, ...fields }, '实验已添加'))
}
const discoverySources = [
  { value: 'observed_action', label: '观察到实际行动' }, { value: 'repeat_use', label: '观察到重复使用' },
  { value: 'self_report', label: '用户自述' }, { value: 'reference', label: '资料或竞品记录' },
  { value: 'ai_hypothesis', label: 'AI 推测' },
]
const discoveryOutcomes = [
  { value: 'success', label: '成功' }, { value: 'failure', label: '未成功' },
  { value: 'absent', label: '缺席' }, { value: 'lost', label: '失访' },
]
const discoveryDecisions = [
  { value: 'continue', label: '继续' }, { value: 'pivot', label: '调整方向' },
  { value: 'hold', label: '暂缓' }, { value: 'end', label: '停止' },
]
const discoveryResultNames = { unknown: '未观察到行为', insufficient: '样本不足', met: '已达门槛', not_met: '未达门槛' }
function localInputDate() {
  const date = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
function planExperiment(record) {
  const ideaRecord = idea.value
  const plan = record?.plan || {}
  const today = localInputDate()
  const releases = data.value.releases.filter(item => item.projectId === ideaRecord.projectId && (item.outcome ?? item.status) === 'published')
  openForm(record ? '修订实验计划' : '制定实验计划', [
    words('hypothesis', '待验证的假设', { value: record?.hypothesis }),
    words('method', '试验方法', { value: record?.method }),
    words('threshold', '成功、失败和停止的条件', { value: record?.threshold }),
    input('cohort', '目标样本', { value: plan.cohort, placeholder: '例如：每周手工导入账单的试用者' }),
    words('eligibility', '样本纳入规则', { value: plan.eligibility }),
    words('metric', '成功事件及计数方式', { value: plan.metric }),
    input('target', '成功率门槛（%）', { type: 'number', min: 1, step: 1, value: plan.target }),
    input('minimumSample', '最少样本数', { type: 'number', min: 1, step: 1, value: plan.minimumSample }),
    input('budgetMinutes', '投入上限（分钟）', { type: 'number', min: 1, step: 1, value: plan.budgetMinutes }),
    input('startsOn', '开始日期', { type: 'date', value: plan.startsOn >= today ? plan.startsOn : today }),
    input('endsOn', '截止日期', { type: 'date', value: plan.endsOn >= today ? plan.endsOn : today }),
    ...(releases.length ? [select('releaseId', '关联实际发布观察', releases.map(item => ({ value: item.id, label: `${item.environment} · ${formatTime(item.observedAt)}` })), { required: false, value: plan.releaseId })] : []),
  ], fields => {
    const { hypothesis, method, threshold, ...nextPlan } = fields
    return action(record ? 'experiment.revise' : 'experiment.create', {
      ...(record ? { id: record.id, expectedRevision: record.revision ?? 1 } : { ideaId: ideaRecord.id }),
      hypothesis, method, threshold, plan: nextPlan,
    }, record ? '创建了新的实验修订' : '实验计划已保存')
  }, { description: record ? '新观察按本版规则统计，已有观察保留在原修订。' : '' })
}
function observeExperiment(experiment) {
  openForm('记录实验观察', [
    select('decision', '结果', ['support', 'contradict', 'inconclusive']),
    words('notes', '观察结果及来源'),
    ...(experiment.plan ? [
      select('sourceKind', '证据类型', discoverySources),
      input('sourceRef', '来源或匿名记录', { placeholder: '例如：试用日志第 2 条' }),
      input('observedOn', '观察日期', { type: 'date', value: localInputDate() }),
      input('sampleKey', '匿名样本编号', { required: false, advanced: true, hint: '同一修订中唯一。可用字母、数字、点、下划线和连字符。' }),
      select('outcome', '样本行为结果', discoveryOutcomes, { required: false, advanced: true, placeholder: '仅实际行为可计数' }),
    ] : []),
  ], fields => {
    const { outcome, sampleKey, ...details } = fields
    return action('experiment.observe', { id: experiment.id, expectedRevision: experiment.revision ?? 1, ...details,
      ...(sampleKey || outcome ? { sampleKey, outcome } : {}),
    }, '实验观察已保存')
  }, { advancedLabel: '计入样本统计' })
}
function reviewExperiment(experiment) {
  const ideaRecord = idea.value
  const revision = experiment.revision ?? 1
  const observationCount = experiment.observations.filter(item => (item.planRevision ?? 1) === revision).length
  openForm('复盘实验', [
    select('decision', '决定', discoveryDecisions),
    words('reason', '依据与反例'),
    input('nextAction', '下一步', { required: false }),
    input('spentMinutes', '实际投入（分钟）', { type: 'number', min: 0, step: 1, required: false }),
    input('revisitOn', '暂缓时的复查日期', { type: 'date', required: false }),
    ...(ideaRecord.projectId ? [input('taskTitle', '后续研发草稿', { required: false, hint: '选择继续或调整时，可创建一条任务草稿。' })] : []),
  ], fields => {
    const { spentMinutes, revisitOn, ...details } = fields
    return action('experiment.review', {
      id: experiment.id, expectedRevision: revision, expectedObservationCount: observationCount, expectedIdeaRevision: ideaRecord.revision,
      ...details, ...(spentMinutes === '' ? {} : { spentMinutes }), ...(revisitOn ? { revisitOn } : {}),
    }, '实验复盘已保存')
  }, { description: `本次复盘使用第 ${revision} 版的 ${observationCount} 条观察。` })
}
function promoteIdea(includeMvp = false) {
  const record = idea.value
  openForm('将想法转为项目', [
    words('reason', '立项理由与证据'),
    select('projectId', '关联已有项目', projectOptions.value, { required: false, placeholder: '留空时创建新项目' }),
    input('taskTitle', '首个任务草稿标题', { required: false }),
    ...(includeMvp ? [
      words('goal', 'MVP 目标'), words('scope', '本版范围'), words('outOfScope', '本版暂缓的内容'),
      words('risk', '待验证风险', { required: false }), input('budgetMinutes', '投入上限（分钟）', { type: 'number', min: 1, step: 1 }),
      words('criteria', '首版验收条件', { hint: '一行一个验收条件。' }),
    ] : []),
  ], async fields => {
    const { reason, projectId, taskTitle, criteria, ...mvp } = fields
    await action('idea.promote', { id: record.id, expectedRevision: record.revision, reason, projectId, taskTitle,
      ...(includeMvp ? { mvp: { ...mvp, criteria: lines(criteria) } } : {}),
    }, '已关联研发项目')
  }, { submitLabel: '确认转为项目' })
}

function createOpportunity() {
  openForm('新建客户商机', [
    input('name', '商机名称', { placeholder: '例如：工作室工单流程' }),
    input('client', '客户名称或代号'),
    words('notes', '沟通摘要', { required: false }),
  ], async fields => {
    const record = await action('opportunity.create', fields, '商机已保存')
    navigate('business', 'opportunity', record.id)
  })
}
function updateOpportunity() {
  const record = opportunity.value
  openForm('更新商机和调研', [
    select('status', '状态', ['inbox', 'discovery', 'ready', 'paused', 'archived'], { value: record.status }),
    input('nextAction', '下一步', { value: record.nextAction, required: false }),
    words('scope', '当前范围', { value: record.scope, required: false }),
    words('criteria', '验收条件', { value: (record.criteria || []).join('\n'), hint: '每行一个条件。', required: false }),
  ], fields => action('opportunity.update', { id: record.id, expectedRevision: record.revision, ...fields, criteria: lines(fields.criteria) }, '商机已更新'))
}
const businessStatusNames = {
  pending: '待完成', recorded: '待确认结果', accepted: '客户已接受', conditional: '有条件接受', rejected: '客户已退回',
  completed: '已移交', unplanned: '未设应收节点', outstanding: '待结算', settled: '已结算', overdue: '已逾期',
  partial: '部分到账', partial_overdue: '部分到账 · 已逾期', paid: '已到账', payment_correction: '到账冲正',
}
function businessTone(status) {
  if (['accepted', 'completed', 'settled', 'paid'].includes(status)) return 'green'
  if (['rejected', 'overdue', 'partial_overdue'].includes(status)) return 'red'
  if (['conditional', 'partial', 'outstanding'].includes(status)) return 'amber'
  return 'neutral'
}
const currencyFormat = currency => new Intl.NumberFormat('zh-CN', { style: 'currency', currency, currencyDisplay: 'code' })
function formatMoney(amount, currency) {
  const format = currencyFormat(currency)
  return format.format(amount / (10 ** format.resolvedOptions().maximumFractionDigits))
}
function minorUnits(amount, currency) {
  const code = String(currency).trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('请填写 3 位字母货币代码。')
  const precision = currencyFormat(code).resolvedOptions().maximumFractionDigits
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(String(amount).trim())
  if (!parts || (parts[2] || '').length > precision) throw new Error('请填写该货币允许的小数位数。')
  const amountCents = Number(parts[1] + (parts[2] || '').padEnd(precision, '0'))
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) throw new Error('请填写有效的正金额。')
  return { amountCents, currency: code }
}
function createQuote() {
  const record = opportunity.value
  openForm('新建报价修订', [
    input('amount', '报价金额'), input('currency', '货币代码', { value: 'CNY' }),
    words('notes', '估算、交付条件和备注', { required: false }),
  ], ({ amount, currency, notes }) => action('opportunity.quote.create', {
    id: record.id, expectedRevision: record.revision, ...minorUnits(amount, currency), notes,
  }, '已保存报价草稿'), { description: '报价会固定当前调研范围和验收条件。' })
}
function confirmQuote(quote) {
  const record = opportunity.value
  openForm('登记报价确认', [
    input('confirmedBy', '客户确认人'), words('source', '客户确认来源'),
    input('occurredAt', '实际确认时间', { type: 'datetime-local', required: false }),
  ], fields => action('opportunity.quote.confirm', {
    id: record.id, expectedRevision: record.revision, quoteId: quote.id, ...fields,
  }, '报价确认已记录'), { description: `报价第 ${quote.version} 版 · ${formatMoney(quote.amountCents, quote.currency)}` })
}
function recordAgreement() {
  const record = opportunity.value
  const quotes = (record.quotes || []).filter(quote => quote.id === record.activeQuoteId)
  openForm('登记商务确认', [
    input('confirmedBy', '客户确认人'), words('reference', '合同或确认记录引用'),
    input('occurredAt', '实际确认时间', { type: 'datetime-local', required: false }),
    select('quoteId', '相关报价', quotes.map(quote => ({ value: quote.id, label: `报价第 ${quote.version} 版` })), { required: false }),
  ], fields => action('opportunity.agreement.record', { id: record.id, expectedRevision: record.revision, ...fields }, '商务确认已记录'))
}
function developmentFields(projection) {
  return [
    words('developmentText', '可共享的研发范围', { value: projection?.scope || '', required: false }),
    words('developmentCriteria', '可共享的研发验收条件（每行一项）', { value: (projection?.criteria || []).join('\n'), required: false }),
  ]
}
function developmentScope(block, questions, required = false) {
  const scope = (block || '').trim()
  const criteria = lines(questions || '')
  if (!scope && !criteria.length && !required) return undefined
  if (!scope || !criteria.length) throw new Error('请同时填写可共享的研发范围和验收条件。')
  return { scope, criteria }
}
function startEngagement() {
  const record = opportunity.value
  const quotes = (record.quotes || []).filter(quote => quote.id === record.activeQuoteId)
  const agreements = (record.agreements || []).filter(entry => entry.scope === record.scope && entry.criteria.join('\n') === record.criteria.join('\n') && (!entry.quoteId || entry.quoteId === record.activeQuoteId))
  openForm('确认交付范围', [
    words('scope', '已确认的交付范围', { value: record.scope }),
    words('criteria', '客户验收条件', { value: (record.criteria || []).join('\n'), hint: '每行一个条件。' }),
    words('confirmation', '人工确认依据', { placeholder: '记录确认人、时间、方式与来源' }),
    ...(quotes.length ? [select('quoteId', '关联已确认报价', quotes.map(quote => ({ value: quote.id, label: `报价第 ${quote.version} 版` })), { required: false })] : []),
    ...(agreements.length ? [select('agreementId', '关联商务确认', agreements.map(entry => ({ value: entry.id, label: `确认记录第 ${entry.version} 版` })), { required: false })] : []),
    select('projectId', '关联已有研发项目', projectOptions.value, { required: false, placeholder: '留空时创建新项目' }),
    input('developmentProjectName', '新研发项目显示名称', { required: false, hint: '会在授权后的项目列表中显示。留空会使用通用委托编号。' }),
    input('taskTitle', '首项研发任务标题', { required: false }),
    ...developmentFields(),
  ], ({ developmentText, developmentCriteria, ...fields }) => action('engagement.start', {
    id: record.id, expectedRevision: record.revision, ...fields, criteria: lines(fields.criteria),
    developmentScope: developmentScope(developmentText, developmentCriteria, Boolean(fields.taskTitle.trim())),
  }, '已建立商业交付记录'), {
    description: '研发任务只接收可共享范围和验收条件。创建任务时两项都要填写。',
    submitLabel: '建立交付记录',
  })
}
function changeEngagement() {
  const record = engagement.value
  const affected = data.value.tasks.filter(item => {
    const current = item.pendingCommercialScope?.engagementId || item.engagementId
    return item.projectId === record.projectId && (!current || current === record.id)
  })
  openForm('记录范围变更', [
    words('scope', '已确认的新范围', { value: record.scope }),
    words('criteria', '新的客户验收条件', { value: record.criteria.join('\n'), hint: '每行一个条件。' }),
    words('confirmation', '变更影响和确认依据', { placeholder: '记录费用、时间、确认来源' }),
    select('affectedTaskIds', '受影响的研发任务', affected.map(item => ({ value: item.id, label: item.title })), {
      required: false, multiple: true, value: [],
    }),
    ...developmentFields(record.developmentProjection),
  ], ({ developmentText, developmentCriteria, ...fields }) => {
    return action('engagement.change', {
      id: record.id, expectedRevision: record.revision, ...fields, criteria: lines(fields.criteria),
      developmentScope: developmentScope(developmentText, developmentCriteria),
    }, '新范围已记录')
  }, { description: '选中的研发任务将暂停交接，等待重新确认范围。' })
}
function addObligation() {
  const record = engagement.value
  openForm('新增应收节点', [
    input('title', '应收节点名称'), input('amount', '应收金额'), input('currency', '货币代码', { value: 'CNY' }),
    input('dueDate', '到期日期', { type: 'date' }), input('milestone', '关联里程碑', { required: false }),
  ], ({ amount, currency, ...fields }) => action('engagement.payment.add', {
    id: record.id, ...fields, ...minorUnits(amount, currency),
  }, '应收节点已登记'))
}
function correctReceipt(receipt) {
  const record = engagement.value
  openForm('更正到账记录', [
    input('amount', '冲正金额', { required: false, hint: '留空时冲正剩余金额。' }), words('notes', '冲正理由'),
    input('occurredAt', '冲正发生时间', { type: 'datetime-local', required: false }),
  ], ({ amount, ...fields }) => action('engagement.payment.correct', {
    id: record.id, receiptId: receipt.id, ...fields,
    ...(amount && { amountCents: minorUnits(amount, receipt.currency).amountCents }),
  }, '冲正记录已登记'), { description: '原到账记录会保留，冲正作为一条新记录入账。' })
}
function canCorrectReceipt(engagement, receipt) {
  if (receipt.type !== 'payment') return false
  const corrected = engagement.observations.filter(item => item.type === 'payment_correction' && item.receiptId === receipt.id)
    .reduce((amount, item) => amount + item.amountCents, 0)
  return corrected < receipt.amountCents
}
const engagementActions = { acceptance: '记录客户验收', handover: '记录资产移交', payment: '记录到账' }
function observeEngagement(type) {
  const record = engagement.value
  const fields = [
    words('notes', type === 'payment' ? '到账情况和凭据' : '实际情况'),
    input('milestone', '关联里程碑', { required: false }),
    input('occurredAt', '实际发生时间', { type: 'datetime-local', required: false }),
  ]
  if (type === 'payment') {
    fields.push(input('amount', '实际到账金额'), input('currency', '货币代码', { value: 'CNY' }),
      input('receiptReference', '到账凭据编号', { required: false }))
    const obligations = record.paymentObligations || []
    if (obligations.length) fields.push(select('obligationId', '关联应收节点', obligations.map(item => ({
      value: item.id, label: `${item.title} · ${formatMoney(item.amountCents, item.currency)}`,
    })), { required: false }))
  } else {
    const outcomes = type === 'acceptance' ? ['accepted', 'conditional', 'rejected'] : ['completed', 'pending']
    fields.push(select('outcome', '结果', outcomes.map(value => ({ value, label: businessStatusNames[value] }))),
      words('sourceRef', '来源引用'))
    const candidates = data.value.candidates.filter(item => item.projectId === record.projectId)
    if (candidates.length) fields.push(select('candidateId', '关联候选版本', candidates.map(item => ({
      value: item.id, label: `候选 ${item.digest?.slice(0, 8) || item.id.slice(0, 8)}`,
    })), { required: false }))
    if (type === 'acceptance') fields.push(input('externalActor', '客户确认人'), words('conditions', '附带条件', { required: false, hint: '有条件接受时，逐行填写条件。' }))
  }
  openForm(engagementActions[type], fields, ({ amount, conditions, currency, ...rest }) => {
    const payment = type === 'payment' ? minorUnits(amount, currency) : {}
    return action('engagement.observe', { id: record.id, type, ...rest, ...payment, ...(conditions && { conditions: lines(conditions) }) }, `已${engagementActions[type]}`)
  })
}

function createProject() {
  openForm('创建项目', [
    input('name', '项目叫什么？', { placeholder: '例如：我的账单整理器' }),
    words('goal', '你想做成什么？', { placeholder: '例如：导入账单时，重复记录只算一笔。', hint: '项目目标会写进给 AI 的任务说明。', rows: 2 }),
    select('structureMode', '项目怎么推进？', [
      { value: 'simple', label: '简单项目 · 直接建任务' },
      { value: 'modular', label: '大项目 · 先按功能拆开' },
    ], { value: 'simple' }),
    input('taskTitle', '第一件要做的事', { required: false, advanced: true, placeholder: '例如：修复重复导入' }),
    words('criterion', '怎么知道这件事做完了？', { required: false, advanced: true, rows: 2 }),
  ], async fields => {
    const record = await action('onboarding.createProject', fields, '项目已创建')
    if (fields.structureMode === 'modular') navigate('projects', 'project', record.projectId, '~map')
    else navigate('projects', record.taskId ? 'task' : 'project', record.taskId ?? record.projectId)
  }, { submitLabel: '创建项目', advancedLabel: '同时添加第一项任务' })
}
async function openExample() {
  const result = await quick('onboarding.openExample', {})
  if (result) navigate('projects', 'task', result.taskId)
}
async function simulateExample() {
  if (!exampleTask.value) return
  const result = await quick('onboarding.simulateExampleDelivery', { taskId: task.value.id, practice: true }, '示例结果已准备，可以查看验收')
  if (result) {
    await nextTick()
    focusPanel(`candidate-${result.candidateId}`)
  }
}
function addMemory(prior) {
  openForm(prior ? '添加替代记录' : '添加项目资料', [
    input('title', '标题', { value: prior?.title || '' }),
    select('kind', '类型', memoryKinds, { value: prior?.kind || 'note' }),
    words('notes', '内容'),
    input('source', '来源', { placeholder: '例如：项目会议纪要' }),
    input('observedAt', '实际观察时间', { type: 'datetime-local', required: false, advanced: true, hint: '默认为本次提交时间。' }),
    input('validUntil', '有效截止', { type: 'datetime-local', required: false, advanced: true }),
    select('shareInHandoff', '允许选入交接', [{ value: 'no', label: '保持私有' }, { value: 'yes', label: '允许手动选择' }], { value: 'no' }),
  ], fields => action('memory.add', { ...fields, projectId: project.value.id, supersedesId: prior?.id,
    observedAt: fields.observedAt ? new Date(fields.observedAt).toISOString() : undefined,
    validUntil: fields.validUntil ? new Date(fields.validUntil).toISOString() : undefined,
    shareInHandoff: fields.shareInHandoff === 'yes' }, prior ? '已保存替代记录，历史可查' : '项目资料已保存'), { advancedLabel: '观察时间与有效期' })
}
function createTask(feature = null) {
  const projectId = project.value.id
  const modular = project.value.structureMode === 'modular'
  openForm('添加任务', [
    input('title', '想让 AI 做什么？', { placeholder: '例如：修复账单重复导入' }),
    ...(modular ? boundaryFields(projectId, { featureId: feature?.id }) : []),
    words('criteria', '怎么知道做完了？', { required: false, hint: '可以先保存草稿，交给 AI 前再补。', placeholder: '例如：导入同一文件两次，列表里仍只有一条记录。' }),
    words('description', '补充背景和限制', { required: false, advanced: true }),
    input('baselineRef', '代码基线 Git SHA', { required: false, advanced: true, hint: '完整的 commit SHA。QJH DevHub 只记录引用。' }),
  ], async ({ featureId, ...fields }) => {
    const record = await action('task.create', { projectId, featureId: modular ? featureId === 'none' ? null : featureId : feature?.id,
      ...fields, criteria: lines(fields.criteria) }, '任务草稿已保存')
    navigate('projects', 'task', record.id)
  }, { description: feature ? `关联功能 · ${featureLabel(feature)}` : '', submitLabel: '保存任务' })
}
function enableModular() {
  const item = project.value
  openForm('改为按功能推进', [], async () => {
    await action('project.enableModular', { id: item.id, expectedManagementRevision: item.managementRevision ?? 0 }, '已启用按功能推进')
    navigate('projects', 'project', item.id, '~map')
  }, {
    description: '以后每次交接都要选一项具体功能，写清修改范围。已有交付保留，继续执行时请重新确认范围。',
    submitLabel: '启用并打开功能地图',
  })
}
function manageActivity(item, kind, activity) {
  const target = kind === 'project' ? '项目' : '任务'
  const label = (activity === 'active' ? '恢复' : activity === 'paused' ? '暂停' : '归档') + target
  const payload = { id: item.id, activity, expectedManagementRevision: item.managementRevision ?? 0,
    ...(kind === 'task' && { expectedRevision: item.revision }) }
  const description = activity === 'active' ? '保留原交付和验收记录。继续执行时需要新的交接和授权。' :
    '移出日常待办，关闭相关交接和接续授权。保留记录，可随时恢复。'
  openForm(label, [], () => action(kind + '.activity', payload, target + (activity === 'active' ? '已恢复' : activity === 'paused' ? '已暂停' : '已归档')),
    { description: '「' + (item.name || item.title) + '」' + description, submitLabel: label })
}
function renameProject() {
  const item = project.value
  openForm('重命名项目', [input('name', '项目名称', { value: item.name })], fields =>
    action('project.rename', { id: item.id, expectedManagementRevision: item.managementRevision ?? 0, ...fields }, '项目名称已更新'),
  { submitLabel: '保存名称' })
}
function renameDraft() {
  const item = task.value
  openForm('修改任务标题', [input('title', '任务标题', { value: item.title })], fields =>
    action('task.rename', { id: item.id, expectedRevision: item.revision, ...fields }, '任务标题已更新'),
  { submitLabel: '保存标题' })
}
function oldHandoff(item) {
  return item.id !== currentHandoff.value?.id
}
function confirmTask() {
  const record = task.value
  const scopeEvidence = record.scopeHold && record.criterionRules?.length ? [
    select('changedRules', '被新范围替换的验收条目', [
      { value: 'preserve', label: '保留原条目及其证据条件' },
      { value: 'remove', label: '明确移除已被替换条目的证据条件' },
    ], { value: 'preserve' }),
  ] : []
  openForm('确认任务要求', [
    input('title', '任务标题', { value: record.title }),
    words('criteria', '怎么知道做完了？', { value: (record.pendingCommercialScope?.criteria ?? record.criteria ?? []).join('\n'), hint: '写清怎么操作、会看到什么。每行一项。', placeholder: '例如：导入同一文件两次，列表里仍只有一条记录。' }),
    ...scopeEvidence,
    words('description', '补充背景和限制', { value: record.pendingCommercialScope?.scope ?? record.description, required: false, advanced: true }),
    input('baselineRef', '代码基线 Git SHA', { required: false, value: record.baselineRef || '', advanced: true }),
  ], ({ changedRules, ...fields }) => {
    const criteria = lines(fields.criteria)
    const criterionRules = changedRules === 'remove' ? record.criterionRules.filter(rule => criteria.includes(rule.criterion)) : undefined
    return action('task.confirm', { id: record.id, expectedRevision: record.revision, ...fields, criteria, criterionRules }, '任务修订已确认')
  },
  { description: record.status === 'inbox' ? '' : '保存后生成新修订。要保留上一轮的接续方向和资料，请用「调整方向」。', submitLabel: '确认任务' })
}
function continuingMemory(handoff) {
  const selected = new Set(handoff?.selectedContext?.map(item => item.id))
  return select('selectedMemoryIds', '随新交接分享的项目资料', shareableMemory.value.map(item => ({ value: item.id, label: item.title })),
    { multiple: true, value: shareableMemory.value.filter(item => selected.has(item.id)).map(item => item.id),
      required: false, hint: '上次选中且仍有效的资料已预选，提交前可以取消。' })
}
function correctTask() {
  const record = task.value
  const returning = record.status === 'needs_changes'
  const previousHandoff = currentHandoff.value
  const previousHandoffId = previousHandoff?.id
  const previousDirection = previousHandoff?.correction?.direction || (returning ? '按退回意见修正，保留其他已确认要求。' : '')
  const selectedCandidate = taskCandidates.value.find(item => item.id === record.currentCandidateId)
  const relevantReports = taskDeliveries.value.filter(item => item.handoffId === previousHandoffId).slice().reverse()
  const selectedReport = relevantReports.find(item => item.id === selectedCandidate?.deliveryId)
  const earlierReports = selectedReport ? [selectedReport, ...relevantReports.filter(item => item.id !== selectedReport.id)] : relevantReports
  const returnedReason = returning ? selectedCandidate?.decisions.at(-1)?.reason : ''
  const fields = [
    words('direction', '给接手 AI 的当前方向', { value: previousDirection, rows: 4, hint: '保留仍适用的决定，改掉过时要求。可以写下已确认的进展和卡点。',
      placeholder: '例如：按账单编号去重保留不变，只重做预览。已跑 CSV 导入，微信真机待核对。' }),
    words('criteria', '这轮怎么确认做完？', { value: record.criteria.join('\n'), hint: '修改与新方向冲突的标准，每行一项。' }),
    words('description', '任务背景和限制', { value: record.description, required: false, advanced: !record.description }),
    words('reason', returning ? '带给 AI 的退回意见' : '告诉 AI 调整的原因', { value: returnedReason, required: false, advanced: !returning }),
  ]
  if (earlierReports.length) {
    fields.push(select('progressDeliveryId', '上一轮回报', [
      { value: 'omit', label: '不放入这次交接' },
      ...earlierReports.map(item => {
        const status = item.id === selectedReport?.id
          ? ({ accepted: '已验收', needs_changes: '已退回' }[record.status] || '正在核对')
          : '其他回报'
        const artifactLabel = item.artifact?.label || item.artifact?.commit?.slice(0, 12)
        return { value: item.id, label: status + ' · ' + (artifactLabel || item.summary.slice(0, 70)) }
      }),
    ], { value: 'omit', advanced: true }))
  }
  if (shareableMemory.value.length) {
    fields.push(continuingMemory(previousHandoff))
  }
  openForm(returning ? '确认修改要求' : '调整 AI 的执行方向', fields, ({ progressDeliveryId, ...values }) => action('task.correct', {
    id: record.id, expectedRevision: record.revision, ...(previousHandoffId && { previousHandoffId }), ...values, criteria: lines(values.criteria),
    ...(progressDeliveryId && progressDeliveryId !== 'omit' && { progressDeliveryId }),
  }, '方向已更新，新交接已准备'), {
    description: `调整将写入修订 ${record.revision + 1} 的新交接，旧授权失效。若外部 AI 仍在运行，请先在原客户端暂停。`,
    submitLabel: '确认方向并准备继续',
    afterSubmit: () => focusPanel('task-connection'),
  })
}
function focusPanel(id) {
  const panel = document.getElementById(id)
  if (panel?.tagName === 'DETAILS') panel.open = true
  for (let parent = panel?.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') parent.open = true
  }
  panel?.focus({ preventScroll: true })
  panel?.scrollIntoView({ block: 'start' })
}
function advanceTask() {
  const view = taskWorkflow.value
  if (!view) return
  if (taskNextAction.value) return taskNextAction.value.run()
  const candidate = taskCandidates.value.find(item => item.id === view.candidateId && isCurrentCandidate(item))
  const candidatePanel = candidate ? `candidate-${candidate.id}` : 'task-delivery'
  switch (view.nextTarget) {
    case 'confirm': confirmTask(); break
    case 'review': focusPanel(candidatePanel); break
    case 'release':
      if (candidate?.status === 'accepted') recordRelease(candidate)
      else focusPanel('task-delivery')
      break
    case 'delivery':
      focusPanel(view.deliveryId ? `delivery-${view.deliveryId}` : 'task-delivery')
      break
    case 'evidence': focusPanel(candidatePanel); break
    case 'managed': focusPanel('managed-codex'); break
    case 'dependencies': focusPanel('task-dependencies'); break
  }
}
function startManagedCodex() {
  const record = task.value
  const { id, revision } = record
  const handoffId = latestManagedRun.value?.replaceable === true ? undefined : currentHandoff.value?.id
  const fields = successorOptions.value.length ? [select('nextTaskId', '人工验收后，自动启动一项后续任务（可选）', successorOptions.value, {
    required: false, placeholder: '不自动启动', hint: '只在当前任务通过人工验收、计划和任务修订仍匹配且满足前置条件时启动。',
  })] : []
  openForm('启动 Codex 执行', fields, ({ nextTaskId }) => action('codex.start', {
    taskId: id, expectedRevision: revision, ...(handoffId && { handoffId }), ...(nextTaskId && { nextTaskId }),
  }, 'Codex 运行已排队'), {
    description: `使用「${record.title}」的修订 ${revision}。${handoffId ? '使用当前交接中的资料。' : '使用当前任务生成交接。'}完成后在这里查看独立验证和候选。`,
    submitLabel: '确认启动',
  })
}
function cancelManagedCodex(run) {
  openForm('停止本次 Codex 运行', [], () => action('codex.cancel', { id: run.id }, '已提交停止请求'), {
    description: '恢复前会检查是否已有本地提交、交付回执或未结束的进程。', submitLabel: '确认停止',
  })
}
function resumeManagedCodex(run) {
  openForm('复核并恢复 Codex', [], () => action('codex.resume', { id: run.id }, '已提交恢复请求'), {
    description: 'QJH DevHub 会先核对上一轮留下的提交和交付回执，然后按当前任务修订恢复。', submitLabel: '确认恢复',
  })
}
function releaseOldCodexRun(run) {
  openForm('核对旧 Codex 运行', [], () => action('codex.releaseStopped', { id: run.id }, '旧运行已核对'), {
    description: '先确认旧进程已经停止，再允许当前修订启动新运行。旧运行记录仍可查看。', submitLabel: '核对是否已停止',
  })
}
function showManagedEvidence(run) {
  const id = run.candidateId ? `candidate-${run.candidateId}` : `delivery-${run.deliveryId}`
  focusPanel(document.getElementById(id) ? id : 'task-delivery')
}
function featureLabel(node) {
  const names = []
  const seen = new Set()
  for (let current = node; current && !seen.has(current.id); current = featuresById.value.get(current.parentId)) {
    names.unshift(current.name)
    seen.add(current.id)
  }
  return names.join(' / ')
}
function boundaryFields(projectId, record) {
  const choices = data.value.features.filter(node => node.projectId === projectId && isAssignableFeature(node))
  return [
    select('featureId', '这次做哪项功能？', [
      { value: 'none', label: '稍后选择，先保存' },
      ...choices.map(node => ({ value: node.id, label: featureLabel(node) })),
    ], { value: choices.some(node => node.id === record.featureId) ? record.featureId : 'none' }),
    words('workScope', '这次只改什么？', { value: record.workScope || '', required: false, rows: 2, placeholder: '例如：只修复课表改期后旧课残留。保留其他班级和个人课程。' }),
    select('workKind', '任务类型', [
      { value: 'feature', label: '实现或修复一项功能' },
      { value: 'integration', label: '联调多个已拆开的功能' },
    ], { value: record.workKind || 'feature', advanced: true }),
  ]
}
function chooseTaskFeature() {
  const current = task.value
  if (taskProject.value.structureMode === 'modular') {
    if (!taskFeatureOptions.value.length) return navigate('projects', 'project', current.projectId, '~map')
    return openForm('确定这次只做什么', boundaryFields(current.projectId, current), values =>
      action('task.setFeature', { id: current.id, expectedRevision: current.revision, ...values, featureId: values.featureId === 'none' ? null : values.featureId }, '功能与范围已保存'),
    { description: current.status !== 'inbox' ? '修改范围会开始新修订，已有交接和验收证据可以从历史查看。' : '', submitLabel: '保存功能与范围' })
  }
  const options = [{ value: 'none', label: '解除关联' }, ...taskFeatureOptions.value.map(node => ({ value: node.id, label: featureLabel(node) }))]
  openForm('选择任务对应的功能', [select('featureId', '功能条目', options, { value: current.featureId || 'none' })], values =>
    action('task.setFeature', { id: current.id, featureId: values.featureId === 'none' ? null : values.featureId }, '已更新任务所属功能'),
  { description: currentHandoff.value ? '已有任务说明保留原功能。要让 AI 使用新关联，可在「交接文件与 MCP 授权」中生成新交接包。' : '' })
}
function changeCriterionRule() {
  const record = task.value
  const prior = currentHandoff.value
  const correction = prior?.correction
  const evidenceSources = [{ value: 'default', label: '通用证据（取消专门条件）' }, { value: 'owner_observation', label: evidenceSourceLabels.owner_observation }]
  if (record.fixture) evidenceSources.push({ value: 'local_check', label: evidenceSourceLabels.local_check })
  const allowManaged = data.value.codexEnabled && !record.fixture && !taskProject.value?.onboardingExample
  if (allowManaged) evidenceSources.push({ value: managedEvidenceSource, label: `${evidenceSourceLabels[managedEvidenceSource]}（${managedEvidenceEnvironment}）` })
  openForm('设置证据条件', [
    select('criterion', '验收条件', record.criteria, { value: record.criteria.length === 1 ? record.criteria[0] : '' }),
    select('source', '要求的证据来源', evidenceSources, { value: 'owner_observation' }),
    input('environment', '要求的验证环境', { value: 'desktop-review', hint: allowManaged ? '受管测试使用 windows-mxc。' : record.fixture ? '合成内置检查使用 local-fixture。' : '' }),
    select('requiresAttachment', '需要证据附件', [{ value: 'no', label: '按观察结果验收' }, { value: 'yes', label: '必须附证据文件' }], { value: 'no', hint: allowManaged ? '人工和合成证据可要求附件，受管测试采用原有运行回执。' : '' }),
    ...(correction && shareableMemory.value.length ? [continuingMemory(prior)] : []),
  ], ({ selectedMemoryIds, ...fields }) => {
    const isManaged = fields.source === managedEvidenceSource
    const rule = { ...fields, environment: isManaged ? managedEvidenceEnvironment : fields.environment, requiresAttachment: !isManaged && fields.requiresAttachment === 'yes' }
    const criterionRules = (record.criterionRules || []).filter(item => item.criterion !== rule.criterion)
    if (fields.source !== 'default') criterionRules.push(rule)
    const payload = { id: record.id, expectedRevision: record.revision, criterionRules }
    return correction
      ? action('task.correct', { ...payload, previousHandoffId: prior.id, direction: correction.direction,
        reason: correction.reason, selectedMemoryIds }, '证据条件和当前交接已更新')
      : action('task.confirm', payload, '验收证据条件已更新')
  },
  { description: '保存将生成新任务修订。旧交接和旧候选仍可查。' })
}
function download(filename, content) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2) + '\n'], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}
async function createHandoff() {
  const id = task.value.id
  const prepared = async () => {
    await nextTick()
    focusPanel('task-connection')
  }
  if (shareableMemory.value.length) {
    openForm('预览交接附带资料', [select('selectedMemoryIds', '手动选择相关项目资料', shareableMemory.value.map(item => ({ value: item.id, label: item.title })),
      { multiple: true, value: [], required: false, hint: '默认不选择。选入的资料正文和来源将进入交接包。' })], async fields => {
      await action('handoff.create', { taskId: id, selectedMemoryIds: fields.selectedMemoryIds }, '任务说明已准备好')
      await prepared()
    }, { submitLabel: '准备任务说明' })
  } else {
    const record = await quick('handoff.create', { taskId: id }, '任务说明已准备好')
    if (record) await prepared()
  }
}
async function receiveReport(report) {
  const result = await action('delivery.receive', report)
  showNotice(result.candidateId ? '结果已保存，请核对验收证据' : '结果已保存')
  return result
}
function focusReceivedDelivery(result) {
  focusPanel(result.candidateId ? `candidate-${result.candidateId}` : `delivery-${result.id}`)
}
function registerResultFile(handoff) {
  openForm('登记成品文件', [
    input('file', '选择成品文件', { type: 'result-file', hint: '最多 50 MiB。文件内容留在本机，工作台只记录文件名和用于识别这份文件的摘要。' }),
  ], async ({ file }) => receiveReport(await localFileDelivery(handoff, file)), {
    submitLabel: '保存并核对结果', afterSubmit: focusReceivedDelivery,
  })
}
function checkResultFile(delivery) {
  openForm('核对手中的文件', [
    input('file', '选择要核对的文件', { type: 'result-file' }),
  ], async ({ file }) => {
    const actual = await localFileArtifact(file)
    if (actual.sha256 !== delivery.artifact.sha256) throw new Error('这个文件的内容与登记的版本不同。请重新选择要核对的文件。')
    matchedFileIds.add(delivery.id)
    showNotice('文件内容与登记版本一致。接下来请按完成标准核对。')
  }, { submitLabel: '核对文件版本' })
}
function submitDelivery(handoff, priorReport = null) {
  openForm(priorReport ? '补交产物报告' : '带回 AI 的结果', [
    input('report', 'AI 返回的报告', { type: 'file', clipboard: true, placeholder: '粘贴 AI 回复，或选择报告文件。' }),
  ], async fields => {
    const report = parseManualDelivery(fields.report)
    if (report?.handoffId !== handoff.id) throw new Error('这份报告属于另一份任务说明。请打开当前任务说明并让 AI 按这一版回传。')
    try {
      return await receiveReport(report)
    } catch (error) {
      if (error.code === 'report_id_conflict') {
        form.value.copyText = manualHandoffInstructions(handoff, priorReport?.id, 'manual-' + crypto.randomUUID())
        form.value.copyLabel = '复制更正说明（新报告编号）'
      }
      throw error
    }
  }, {
    description: priorReport ? '把补交说明发给 AI，拿到带提交号或构建摘要的报告后贴回来。' : '',
    copyText: manualHandoffInstructions(handoff, priorReport?.id),
    copyLabel: priorReport ? '复制补交说明' : '让 AI 按格式重发',
    copyOnError: !priorReport,
    alternativeLabel: '我有成品文件',
    alternative: () => registerResultFile(handoff),
    afterSubmit: focusReceivedDelivery,
    submitLabel: '保存并查看结果',
  })
}
async function createGrant(handoff) {
  await quick('grant.create', { handoffId: handoff.id }).then(record => {
    if (!record) return
    const instruction = [
      `先从 QJH DevHub 读取交接 get_handoff(projectId=${handoff.projectId}, handoffId=${handoff.id})，以读取结果和当前任务修订 ${handoff.revision} 为准。`,
      `工作顺序\n${handoffWorkOrder}\n做法使用 report_direction 回报，交付使用 submit_delivery 回传，均使用本次读取的交接标识。`,
    ].join('\n\n')
    openForm('连接支持 MCP 的 AI', [
      words('token', '短期授权码', { value: record.token, rows: 2 }),
      words('instruction', '连接后发给 AI 的任务指令', { value: instruction, rows: 3 }),
    ], async () => {}, {
      description: `本机 stdio 用 node 启动安装目录的 src/mcp.mjs。把授权码填入客户端进程的 DEVHUB_MCP_TOKEN，DEVHUB_PORT 填 ${location.port || '4180'}。聊天里只发任务指令。`,
      submitLabel: '完成',
    })
  })
}
const manualEvidenceCriteria = computed(() => (task.value?.criteria ?? []).filter(criterion => {
  const rule = task.value.criterionRules?.find(item => item.criterion === criterion)
  return !rule || rule.source === 'owner_observation'
}))
function isExampleFixture(candidate) {
  return Boolean(exampleTask.value && taskDeliveries.value.find(item => item.id === candidate.deliveryId)?.artifact?.content)
}
function addEvidence(candidate, criterion) {
  const eligible = manualEvidenceCriteria.value
  if (!eligible.length || (criterion && !eligible.includes(criterion))) return
  const environment = task.value.criterionRules?.find(item => item.criterion === criterion)?.environment
  const failed = candidateChecks(candidate).some(check => check.criterion === criterion && check.status === 'failed')
  const delivery = taskDeliveries.value.find(item => item.id === candidate.deliveryId)
  const needsLocalFile = delivery?.artifact?.kind === 'build_digest' && !matchedFileIds.has(delivery.id) &&
    (delivery.reportId.startsWith('file-') || !task.value.criterionRules?.some(rule => rule.criterion === criterion && rule.environment !== 'desktop-review'))
  openForm('记录亲手核对结果', [
    select('criterion', '验收条件', eligible, { value: criterion || (eligible.length === 1 ? eligible[0] : '') }),
    select('result', '实际结果', [{ value: 'pass', label: '我检查后确认符合要求' }, { value: 'fail', label: '我检查后发现问题' }]),
    ...(needsLocalFile ? [input('file', '选择刚核对过的文件', { type: 'result-file', hint: '请选择与本次交付对应的文件。还没拿到成品时，请等拿到后再记录。' })] : []),
    input('environment', '在哪里检查的？', { value: environment || 'desktop-review', advanced: !environment }),
    words('notes', '你实际看到了什么？', { placeholder: '写下怎么检查、看到什么，也可以填对应记录的位置。' }),
  ], async ({ file, ...fields }) => {
    if (needsLocalFile && (await localFileArtifact(file)).sha256 !== delivery.artifact.sha256) {
      throw new Error('所选文件与这次交付的版本不同，请选择刚核对过的正确版本。')
    }
    const result = await action('evidence.add', { candidateId: candidate.id, ...fields }, '证据已记录')
    if (needsLocalFile) matchedFileIds.add(delivery.id)
    return result
  }, {
    description: failed ? '这项上次未通过。请重新操作，记录这次实际看到的结果。' : '先用这次交付的版本完成检查，再记录看到的结果。',
  })
}
function verifyEvidence(candidate) {
  return quick('candidate.verify', { id: candidate.id }, '已重新核验证据')
}
function uploadEvidenceAttachment(entry) {
  openForm('上传证据附件', [input('file', '选择 PNG 或 UTF-8 文本', { type: 'attachment', hint: '单个文件最多 5 MiB。' })], async ({ file }) => {
    if (!(file instanceof File) || file.size > 5 * 1024 * 1024) throw new Error('请选择 5 MiB 以内的文件。')
    const contentType = /\.png$/i.test(file.name) ? 'image/png' : /\.txt$/i.test(file.name) ? 'text/plain' : file.type
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result.split(',')[1])
      reader.onerror = () => reject(new Error('未能读取本机文件。'))
      reader.readAsDataURL(file)
    })
    const result = await api(`/api/evidence/${entry.id}/attachments`, { filename: file.name, contentType, base64 })
    mergeState(result.state)
    showNotice('证据附件已保存')
  })
}
function decideCandidate(candidate, decision, reason = '') {
  openForm(decision === 'accept' ? '确认验收通过' : '退回修改', [
    words('reason', decision === 'accept' ? '你核对了什么？' : '哪些地方需要修改？', {
      value: reason,
      placeholder: exampleTask.value && decision === 'accept' ? '从两项检查里选一项，写下你看到的实际结果。' : undefined,
      rows: 2,
    }),
  ], fields => action('candidate.decide', { id: candidate.id, decision, expectedGateDigest: candidate.gate?.digest, ...fields }, decision === 'accept' ? '候选已验收' : '候选已退回'), {
    submitLabel: decision === 'accept' ? '确认通过' : '退回修改',
  })
}
function recordRelease(candidate) {
  const projectId = candidate?.projectId ?? project.value.id
  openForm(candidate ? '记录发布观察' : '补录历史观察', [
    input('environment', '实际目标环境'),
    select('outcome', '观察类型', releaseKinds, { value: 'observed' }),
    input('observedAt', '实际观察时间', { type: 'datetime-local', step: 1, required: !candidate }),
    input('sourceRef', '凭据或来源说明', { required: !candidate }),
    input('runningVersion', '实际运行版本（如已核实）', { required: false, placeholder: '例如：0.6.0 或产物摘要' }),
    words('notes', candidate ? '实际观察及来源' : '观察事实'),
  ], fields => action('release.observe', { projectId, ...(candidate && { candidateId: candidate.id }), ...fields, observedAt: fields.observedAt ? new Date(fields.observedAt).toISOString() : undefined }, '发布观察已添加'), {
    description: candidate ? '仅保存观察事实。' : '根据当时的凭据补录，候选版本标为未知。',
  })
}
function createRun() {
  const options = [{ value: 'fixture', label: '合成演示 · 固定响应' }]
  if (data.value.modelEnabled) options.push({ value: 'ollama', label: 'Ollama · 本机预装模型' })
  openForm('预览双角色运行', [select('mode', '执行方式', options, { value: options[0].value })],
    fields => action('run.create', { taskId: task.value.id, ...fields }, '运行待批准'), {
      description: '实现方案和审查串行运行，结果始终等待人工验收。',
      submitLabel: '生成运行预览',
    })
}
function resumeProvider(run) {
  openForm('恢复本机模型派发', [], () => action('run.resume', { id: run.id, providerChecked: true }, '本机派发已恢复'), {
    description: '请先在本机确认 Ollama 已空闲，或已重新启动，再恢复后续派发。',
    submitLabel: '确认模型已空闲',
  })
}
onMounted(() => {
  mobileLayout.addEventListener('change', onLayoutChange)
  window.addEventListener('hashchange', onHashChange)
  loadState()
  poll = setInterval(async () => {
    if (auth.value !== 'ready' || busy.value || pollActive || document.visibilityState !== 'visible') return
    if (!project.value && !task.value && !(selectedPage.value.id === 'overview' && data.value.tasks.length) &&
        ![...data.value.runs, ...data.value.codexRuns].some(item => ['queued', 'running', 'cancelling'].includes(item.status))) return
    pollActive = true
    try {
      await loadState(true)
    } finally {
      pollActive = false
    }
  }, 4000)
})
onUnmounted(() => {
  mobileLayout.removeEventListener('change', onLayoutChange)
  window.removeEventListener('hashchange', onHashChange)
  clearInterval(poll)
  clearTimeout(noticeTimeout)
})
</script>

<template>
  <div v-if="auth !== 'ready'" class="access-screen">
    <div class="access-card">
      <div class="brand"><BrandName /></div>
      <template v-if="auth === 'locked'">
        <h1>AI 项目工作台</h1>
        <form class="access-form" @submit.prevent="login">
          <div class="field"><label for="owner-code">本机登录码</label><input id="owner-code" v-model="ownerCode" name="code" type="password" required autocomplete="off" aria-describedby="login-code-help" /><small id="login-code-help">从 QJH DevHub 启动窗口复制。需要新码时，在该窗口按 Enter。</small></div>
          <div v-if="loginError" class="error-banner" role="alert">{{ loginError }}</div>
          <button type="submit" class="button primary" :disabled="busy">{{ busy ? '正在登录…' : '进入 QJH DevHub' }}<Icon name="arrow" :size="17" /></button>
        </form>
      </template>
      <template v-else-if="auth === 'error'">
        <h1>连接未就绪</h1>
        <p role="alert">{{ globalError }}</p>
        <button type="button" class="button primary" @click="loadState">重试连接</button>
      </template>
      <p v-else role="status">正在连接本地服务…</p>
    </div>
  </div>

  <div v-else class="shell">
    <aside id="devhub-navigation" ref="drawer" class="sidebar" :class="{ 'sidebar-open': mobileMenu }" :role="mobileMenu ? 'dialog' : undefined" :aria-modal="mobileMenu || undefined" :aria-label="mobileMenu ? '导航' : undefined" @keydown="onDrawerKey" @click="mobileMenu && $event.target.closest('a') && (mobileMenu = false)">
      <a class="brand" href="#overview" aria-label="QJH DevHub 首页"><BrandName /></a>
      <button v-if="mobileMenu" type="button" class="icon-button drawer-close" aria-label="关闭导航" @click="mobileMenu = false"><Icon name="close" :size="18" /></button>
      <nav aria-label="主导航">
        <div class="navigation">
          <a v-for="nav in primaryNavigation" :key="nav.id" :href="'#' + nav.id" :class="{ 'nav-active': selectedPage.id === nav.id }" :aria-current="selectedPage.id === nav.id ? 'page' : undefined">
            <Icon :name="nav.icon" :size="18" />{{ nav.label }}
          </a>
        </div>
        <details class="more-navigation" :open="moreNavigation.some(item => item.id === selectedPage.id)">
          <summary><Icon name="settings" :size="17" />更多工具</summary>
          <div class="navigation">
            <a v-for="nav in moreNavigation" :key="nav.id" :href="'#' + nav.id" :class="{ 'nav-active': selectedPage.id === nav.id }" :aria-current="selectedPage.id === nav.id ? 'page' : undefined">
              <Icon :name="nav.icon" :size="18" />{{ nav.label }}
            </a>
            <a href="/api/backup" download><Icon name="download" :size="17" />导出本地备份</a>
          </div>
        </details>
      </nav>
    </aside>
    <div v-if="mobileMenu" class="sidebar-scrim" aria-hidden="true" @click="mobileMenu = false"></div>

    <div class="workspace" :inert="mobileMenu">
      <header class="topbar" :class="{ 'topbar-root': !route.kind }">
        <div class="breadcrumbs">
          <button ref="menuButton" class="icon-button mobile-toggle" type="button" aria-controls="devhub-navigation" :aria-expanded="mobileMenu" aria-label="打开导航" @click="mobileMenu = true"><Icon name="menu" :size="20" /></button>
          <nav v-if="route.kind" class="ancestor-links" aria-label="上级页面">
            <Icon name="arrow" class="back-arrow" :size="14" />
            <a class="crumb-root" :href="'#' + selectedPage.id">{{ selectedPage.label }}</a>
            <template v-if="taskProject">
              <Icon name="chevron" :size="13" /><a :href="'#projects/project/' + taskProject.id">{{ taskProject.name }}</a>
            </template>
          </nav>
          <span v-else class="current-crumb">{{ selectedPage.label }}</span>
        </div>
      </header>

      <main class="main-content">
        <div v-if="globalError" class="error-banner dismissible" role="alert"><span>{{ globalError }}</span><button class="icon-button" type="button" aria-label="关闭错误提示" @click="globalError = ''"><Icon name="close" :size="15" /></button></div>

        <HomeOverview v-if="selectedPage.id === 'overview'" :projects="personalProjects" :archived-count="archivedProjects.length" :project-entries="projectEntries" :task-entries="workspaceTasks"
          :busy="busy" :has-sample="Boolean(exampleProject)" @create-project="createProject" @open-example="openExample" />

        <template v-else-if="selectedPage.id === 'ideas'">
          <template v-if="route.kind === 'idea' && idea">
            <header class="page-heading">
              <div><h1>{{ idea.title }}</h1><p v-if="idea.notes">{{ idea.notes }}</p></div>
              <div class="button-row">
                <button v-if="idea.status !== 'promoted'" type="button" class="button secondary" @click="updateIdea">更新状态</button>
                <button v-if="idea.status === 'ready'" type="button" class="button primary" @click="promoteIdea()">转为项目<Icon name="arrow" :size="17" /></button>
                <button v-if="idea.status === 'ready'" type="button" class="text-button" @click="promoteIdea(true)">按首版范围立项</button>
              </div>
            </header>
            <div class="detail-meta">
              <span class="badge" :class="'badge-' + (statusColors[idea.status] || 'neutral')">{{ statusNames[idea.status] }}</span>
              <span>{{ ideaGoals.find(option => option.value === idea.goal)?.label }}</span><span v-if="idea.nextAction">下一步 · {{ idea.nextAction }}</span>
              <span v-if="idea.revisitOn">复查日期 · {{ idea.revisitOn }}</span>
              <a v-if="idea.projectId" class="text-button" :href="'#projects/project/' + idea.projectId">查看研发项目<Icon name="arrow" :size="16" /></a>
            </div>
            <section v-if="idea.promotion" class="panel space-top">
              <header class="panel-header"><h2><Icon name="check" :size="18" />立项决定</h2><time>{{ formatTime(idea.promotion.decidedAt) }}</time></header>
              <div class="detail-record">
                <p>{{ idea.promotion.request?.reason }}</p>
                <dl v-if="idea.promotion.request?.mvp" class="definitions">
                  <dt>首版目标</dt><dd>{{ idea.promotion.request.mvp.goal }}</dd>
                  <dt>本版范围</dt><dd>{{ idea.promotion.request.mvp.scope }}</dd>
                  <dt>延期</dt><dd>{{ idea.promotion.request.mvp.outOfScope }}</dd>
                  <dt>投入上限</dt><dd>{{ idea.promotion.request.mvp.budgetMinutes }} 分钟</dd>
                  <template v-if="idea.promotion.request.mvp.risk"><dt>待验证</dt><dd>{{ idea.promotion.request.mvp.risk }}</dd></template>
                  <dt>验收条件</dt><dd>{{ idea.promotion.request.mvp.criteria.join('；') }}</dd>
                </dl>
                <a v-if="idea.promotion.taskId" class="text-button gutter-top" :href="'#projects/task/' + idea.promotion.taskId">查看立项任务<Icon name="arrow" :size="16" /></a>
              </div>
            </section>
            <section class="panel space-top">
              <header class="panel-header"><h2><Icon name="flask" :size="18" />实验</h2><div class="button-row"><button type="button" class="button primary button-small" @click="createExperiment"><Icon name="plus" :size="16" />新建实验</button><button type="button" class="text-button" @click="planExperiment()">制定样本计划</button></div></header>
              <div v-if="!data.experiments.some(item => item.ideaId === idea.id)" class="empty">还没有实验。</div>
              <article v-for="item in data.experiments.filter(entry => entry.ideaId === idea.id)" :key="item.id" class="detail-record">
                <div class="record-title"><h3>{{ item.hypothesis }}</h3><div class="button-row"><button type="button" class="button secondary button-small" @click="observeExperiment(item)">记录观察</button><button type="button" class="text-button" @click="reviewExperiment(item)">复盘</button></div></div>
                <p v-if="item.plan && item.result"><strong>{{ discoveryResultNames[item.result.status] }}</strong> · 成功 {{ item.result.successes }} / {{ item.result.sampleSize }}<template v-if="item.result.successRate !== null">（{{ item.result.successRate }}%）</template></p>
                <details>
                  <summary>方法与判断标准</summary>
                  <dl class="definitions"><dt>方法</dt><dd>{{ item.method }}</dd><dt>判断标准</dt><dd>{{ item.threshold }}</dd></dl>
                  <template v-if="item.plan">
                  <dl class="definitions">
                    <dt>计划修订</dt><dd>V{{ item.revision }} · {{ item.plan.startsOn }} 至 {{ item.plan.endsOn }} · 最多 {{ item.plan.budgetMinutes }} 分钟</dd>
                    <dt>检验样本</dt><dd>{{ item.plan.cohort }} · {{ item.plan.eligibility }}</dd>
                    <dt>计数规则</dt><dd>{{ item.plan.metric }} · 至少 {{ item.plan.minimumSample }} 个样本 · 成功率目标 {{ item.plan.target }}%</dd>
                    <template v-if="item.plan.releaseId">
                      <dt>试用发布</dt><dd>{{ data.releases.find(release => release.id === item.plan.releaseId)?.environment || '发布观察' }} · {{ formatTime(data.releases.find(release => release.id === item.plan.releaseId)?.observedAt) }}</dd>
                    </template>
                    <template v-if="item.result">
                      <dt>其他结果</dt><dd>未成功 {{ item.result.failures }} · 缺席 {{ item.result.absent }} · 失访 {{ item.result.lost }}</dd>
                    </template>
                  </dl>
                  </template>
                  <button type="button" class="text-button" @click="planExperiment(item)">{{ item.plan ? '修订计划' : '添加样本规则' }}</button>
                </details>
                <details v-if="item.observations?.length">
                  <summary>观察记录（{{ item.observations.length }}）</summary>
                <div v-for="observation in item.observations" :key="observation.id" class="subline">
                  <span class="badge" :class="'badge-' + (statusColors[observation.decision] || 'neutral')">{{ statusNames[observation.decision] }}</span>
                  <span>{{ observation.notes }}<template v-if="observation.sourceKind"><br>V{{ observation.planRevision }} · {{ discoverySources.find(source => source.value === observation.sourceKind)?.label }} · {{ observation.sourceRef }}<template v-if="observation.sampleKey"> · {{ observation.sampleKey }} / {{ discoveryOutcomes.find(outcome => outcome.value === observation.outcome)?.label }}</template></template></span>
                  <time>{{ observation.observedOn || formatTime(observation.createdAt) }}</time>
                </div>
                </details>
                <details v-if="item.planHistory?.length" class="gutter-top">
                  <summary>历史计划（{{ item.planHistory.length }}）</summary>
                  <div v-for="entry in item.planHistory" :key="entry.revision" class="subline">
                    <strong>V{{ entry.revision }}</strong>
                    <span>{{ entry.hypothesis }} · {{ entry.threshold }}<template v-if="entry.plan"><br>{{ entry.plan.metric }} · 目标 {{ entry.plan.target }}% · {{ entry.plan.startsOn }} 至 {{ entry.plan.endsOn }}</template><br>{{ discoveryResultNames[entry.result.status] }} · 样本 {{ entry.result.sampleSize }}</span>
                    <time>{{ formatTime(entry.endsRecordedAt) }}</time>
                  </div>
                </details>
                <component v-if="item.reviews?.length" :is="item.reviews.length > 1 ? 'details' : 'div'">
                <summary v-if="item.reviews.length > 1">复盘记录（{{ item.reviews.length }}） · 最近一次：{{ discoveryDecisions.find(entry => entry.value === item.reviews.at(-1).decision)?.label }}</summary>
                <div v-for="review in item.reviews.slice().reverse()" :key="review.id" class="subline">
                  <strong>{{ discoveryDecisions.find(decision => decision.value === review.decision)?.label }} · V{{ review.planRevision }}</strong>
                  <span>{{ review.reason }} · {{ discoveryResultNames[review.result.status] }}<template v-if="review.nextAction"><br>下一步 · {{ review.nextAction }}</template><template v-if="review.revisitOn"><br>复查 · {{ review.revisitOn }}</template><br v-if="review.taskId"><a v-if="review.taskId" class="text-button" :href="'#projects/task/' + review.taskId">查看后续任务</a></span>
                  <time>{{ formatTime(review.decidedAt) }}</time>
                </div>
                </component>
              </article>
            </section>
          </template>
          <section v-else-if="route.kind || route.id" class="panel project-next">
            <h1>找不到想法</h1>
            <a class="button primary" href="#ideas">返回想法列表<Icon name="arrow" :size="17" /></a>
          </section>
          <template v-else>
            <header class="page-heading"><h1>想法与实验</h1><button type="button" class="button primary" @click="createIdea"><Icon name="plus" :size="18" />新建想法</button></header>
            <section class="panel" aria-label="想法列表">
              <div v-if="!data.ideas.length" class="empty">还没有想法。</div>
              <a v-for="item in data.ideas" :key="item.id" class="queue-row" :href="'#ideas/idea/' + item.id">
                <span class="tone-icon lavender"><Icon name="idea" :size="17" /></span>
                <span class="row-label"><b>{{ item.title }}</b><small>{{ item.nextAction || item.notes || ideaGoals.find(option => option.value === item.goal)?.label }}</small></span>
                <span class="badge" :class="'badge-' + (statusColors[item.status] || 'neutral')">{{ statusNames[item.status] }}</span><Icon name="chevron" :size="16" class="row-arrow" />
              </a>
            </section>
          </template>
        </template>

        <template v-else-if="selectedPage.id === 'business'">
          <template v-if="route.kind === 'opportunity' && opportunity">
            <header class="page-heading">
              <div><h1>{{ opportunity.name }}</h1><p>{{ opportunity.client }}<template v-if="opportunity.notes"> · {{ opportunity.notes }}</template></p></div>
              <div class="button-row">
                <button v-if="!engagement" type="button" class="button" :class="opportunity.status === 'ready' ? 'secondary' : 'primary'" @click="updateOpportunity">更新调研</button>
                <button v-if="!engagement && opportunity.status === 'ready'" type="button" class="button primary" @click="startEngagement">确认交付范围<Icon name="arrow" :size="17" /></button>
                <button v-if="engagement" type="button" class="button secondary" @click="changeEngagement">提交范围变更</button>
              </div>
            </header>
            <div class="detail-meta">
              <span class="badge" :class="'badge-' + (statusColors[opportunity.status] || 'neutral')">{{ opportunity.status === 'ready' ? '待确认范围' : statusNames[opportunity.status] }}</span>
              <span v-if="opportunity.nextAction">下一步 · {{ opportunity.nextAction }}</span>
              <a v-if="engagement?.projectId" class="text-button" :href="'#projects/project/' + engagement.projectId">打开研发项目<Icon name="arrow" :size="16" /></a>
            </div>
            <div v-if="engagement?.summary" class="detail-meta space-top" aria-label="委托状态">
              <span class="badge" :class="'badge-' + businessTone(engagement.summary.acceptance)">客户验收 · {{ businessStatusNames[engagement.summary.acceptance] }}</span>
              <span class="badge" :class="'badge-' + businessTone(engagement.summary.handover)">资产移交 · {{ businessStatusNames[engagement.summary.handover] }}</span>
              <span class="badge" :class="'badge-' + businessTone(engagement.summary.payment.status)">账款 · {{ businessStatusNames[engagement.summary.payment.status] }}</span>
            </div>
            <section class="panel space-top">
              <header class="panel-header"><h2><Icon name="file" :size="18" />{{ engagement ? '已确认范围' : '调研范围' }}</h2><span v-if="engagement">修订 {{ engagement.revision }}</span></header>
              <div class="detail-record">
                <p v-if="engagement?.scope || opportunity.scope">{{ engagement?.scope || opportunity.scope }}</p>
                <p v-else class="muted">待填写调研范围。</p>
                <ol v-if="(engagement?.criteria || opportunity.criteria)?.length" class="criteria-list"><li v-for="criterion in (engagement?.criteria || opportunity.criteria)" :key="criterion">{{ criterion }}</li></ol>
                <details v-if="engagement?.developmentProjection">
                  <summary>共享给研发的范围</summary>
                  <p>{{ engagement.developmentProjection.scope }}</p>
                  <ol class="criteria-list"><li v-for="criterion in engagement.developmentProjection.criteria" :key="criterion">{{ criterion }}</li></ol>
                </details>
                <details v-if="engagement?.history?.length">
                  <summary>范围确认历史</summary>
                  <div v-for="entry in engagement.history" :key="entry.revision" class="subline"><strong>修订 {{ entry.revision }}</strong><span>{{ entry.scope }} · {{ entry.confirmation }}</span><time>{{ formatTime(entry.createdAt) }}</time></div>
                </details>
              </div>
            </section>
            <component v-if="!engagement || opportunity.quotes?.length || opportunity.agreements?.length" :is="engagement ? 'details' : 'section'" :key="opportunity.id + Boolean(engagement)"
              :class="engagement ? 'progressive-panel space-top' : 'panel space-top'">
              <summary v-if="engagement"><Icon name="file" :size="18" /><strong>报价和商务确认</strong></summary>
              <header v-else class="panel-header">
                <h2><Icon name="file" :size="18" />报价和商务确认</h2>
                <div v-if="!engagement" class="button-row">
                  <button type="button" class="button secondary button-small" :disabled="!opportunity.scope || !opportunity.criteria?.length" @click="createQuote">新建报价</button>
                  <button type="button" class="button secondary button-small" :disabled="!opportunity.scope || !opportunity.criteria?.length" @click="recordAgreement">登记商务确认</button>
                </div>
              </header>
              <div v-if="!opportunity.quotes?.length && !opportunity.agreements?.length" class="empty">{{ !opportunity.scope || !opportunity.criteria?.length ? '先记录调研范围和验收条件。' : '尚未记录报价及商务确认。' }}</div>
              <article v-for="quote in opportunity.quotes || []" :key="quote.id" class="detail-record">
                <div class="record-title">
                  <h3>报价第 {{ quote.version }} 版 · <span class="numeric">{{ formatMoney(quote.amountCents, quote.currency) }}</span></h3>
                  <button v-if="!engagement && !quote.confirmation && opportunity.quotes.at(-1)?.id === quote.id && quote.scope === opportunity.scope && quote.criteria.join('\n') === opportunity.criteria.join('\n')" type="button" class="button secondary button-small" @click="confirmQuote(quote)">登记报价确认</button>
                  <span v-else class="badge" :class="quote.id === opportunity.activeQuoteId ? 'badge-green' : 'badge-neutral'">{{ quote.id === engagement?.quoteId ? '启动引用' : quote.id === opportunity.activeQuoteId ? '已确认' : quote.confirmation ? '历史确认' : '报价草稿' }}</span>
                </div>
                <p v-if="quote.notes">{{ quote.notes }}</p>
                <p v-if="quote.confirmation" class="muted">{{ quote.confirmation.confirmedBy }} · {{ quote.confirmation.source }} · {{ formatTime(quote.confirmation.occurredAt) }}</p>
              </article>
              <div v-for="agreement in opportunity.agreements || []" :key="agreement.id" class="queue-row">
                <span class="row-label"><b>商务确认第 {{ agreement.version }} 版</b><small>{{ agreement.reference }} · {{ agreement.confirmedBy }}</small></span>
                <span v-if="engagement?.agreementId === agreement.id" class="badge badge-green">启动引用</span><time>{{ formatTime(agreement.occurredAt) }}</time>
              </div>
            </component>
            <section v-if="engagement" class="panel space-top">
              <header class="panel-header"><h2><Icon name="business" :size="18" />应收与结算</h2><div class="button-row">
                <button type="button" class="button secondary button-small" @click="addObligation">新增应收节点</button>
                <button type="button" class="button secondary button-small" @click="observeEngagement('payment')">{{ engagementActions.payment }}</button>
              </div></header>
              <div v-if="!engagement.summary?.payment.obligations.length && !engagement.summary?.payment.totals.length" class="empty">暂无应收或到账记录。</div>
              <div v-for="item in engagement.summary?.payment.obligations || []" :key="item.id" class="detail-record">
                <div class="record-title"><h3>{{ item.title }}</h3>
                <span class="badge" :class="'badge-' + businessTone(item.status)">{{ businessStatusNames[item.status] }}</span>
                </div>
                <p>到期 {{ item.dueDate }}<template v-if="item.milestone"> · {{ item.milestone }}</template></p>
                <p class="numeric">应收 {{ formatMoney(item.amountCents, item.currency) }} · 实收 {{ formatMoney(item.receivedCents, item.currency) }} · 待收 {{ formatMoney(item.remainingCents, item.currency) }}</p>
              </div>
              <div v-for="item in engagement.summary?.payment.totals || []" :key="item.currency" class="detail-record">
                <b>{{ item.currency }} 汇总</b><p>应收 {{ formatMoney(item.requiredCents, item.currency) }} · 净实收 {{ formatMoney(item.receivedCents, item.currency) }} · 待收 {{ formatMoney(item.remainingCents, item.currency) }}<template v-if="item.unallocatedCents"> · 待归入应收节点的实收 {{ formatMoney(item.unallocatedCents, item.currency) }}</template></p>
              </div>
            </section>
            <section v-if="engagement" class="panel space-top">
              <header class="panel-header">
                <h2><Icon name="business" :size="18" />交付记录</h2>
                <div class="button-row"><button v-for="kind in ['acceptance', 'handover']" :key="kind" type="button" class="button secondary button-small" @click="observeEngagement(kind)">{{ engagementActions[kind] }}</button></div>
              </header>
              <div v-if="!engagement.observations.length" class="empty">暂无交付记录。</div>
              <div v-for="item in engagement.summary?.milestones || []" :key="item.name" class="detail-record">
                <h3>{{ item.name }}</h3><div class="button-row gutter-top">
                <span class="badge" :class="'badge-' + businessTone(item.acceptance)">客户验收 · {{ businessStatusNames[item.acceptance] }}</span>
                <span class="badge" :class="'badge-' + businessTone(item.handover)">资产移交 · {{ businessStatusNames[item.handover] }}</span>
                </div>
              </div>
              <div v-for="item in engagement.observations.slice().reverse()" :key="item.id" class="detail-record">
                <div class="record-title"><h3>{{ businessStatusNames[item.outcome] || businessStatusNames[item.type] || statusNames[item.type] }}
                  <span v-if="item.amountCents" class="numeric"> · {{ item.type === 'payment_correction' ? '−' : '' }}{{ formatMoney(item.amountCents, item.currency) }}</span></h3>
                  <time>{{ formatTime(item.occurredAt || item.createdAt) }}</time></div>
                <p>{{ item.notes }}</p>
                <p v-if="item.conditions?.length">附带条件 · {{ item.conditions.join('、') }}</p>
                <p v-if="item.milestone">里程碑 · {{ item.milestone }}</p>
                <details v-if="item.externalActor || item.sourceRef || item.receiptReference || item.candidateDigest">
                  <summary>凭据与来源</summary>
                  <dl class="definitions">
                    <template v-if="item.externalActor"><dt>确认人</dt><dd>{{ item.externalActor }}</dd></template>
                    <template v-if="item.sourceRef"><dt>来源</dt><dd>{{ item.sourceRef }}</dd></template>
                    <template v-if="item.receiptReference"><dt>凭据</dt><dd>{{ item.receiptReference }}</dd></template>
                    <template v-if="item.candidateDigest"><dt>候选</dt><dd>{{ item.candidateDigest }}</dd></template>
                  </dl>
                </details>
                <button v-if="canCorrectReceipt(engagement, item)" type="button" class="text-button gutter-top" @click="correctReceipt(item)">冲正</button>
              </div>
            </section>
          </template>
          <section v-else-if="route.kind || route.id" class="panel project-next">
            <h1>找不到商机</h1>
            <a class="button primary" href="#business">返回商机列表<Icon name="arrow" :size="17" /></a>
          </section>
          <template v-else>
            <header class="page-heading"><h1>客户与交付</h1><button type="button" class="button primary" @click="createOpportunity"><Icon name="plus" :size="18" />新建商机</button></header>
            <section class="panel" aria-label="客户商机">
              <div v-if="!data.opportunities.length" class="empty">还没有客户商机。</div>
              <a v-for="item in data.opportunities" :key="item.id" class="queue-row" :href="'#business/opportunity/' + item.id">
                <span class="tone-icon mint"><Icon name="business" :size="17" /></span><span class="row-label"><b>{{ item.name }}</b><small>{{ item.client }}<template v-if="item.nextAction"> · {{ item.nextAction }}</template></small></span>
                <span class="badge" :class="'badge-' + (statusColors[item.status] || 'neutral')">{{ item.status === 'ready' ? '待确认范围' : statusNames[item.status] }}</span><Icon name="chevron" :size="16" class="row-arrow" />
              </a>
            </section>
          </template>
        </template>

        <template v-else>
          <template v-if="task">
            <header class="page-heading">
              <div>
                <h1>{{ task.title }}</h1>
                <p v-if="task.description">{{ task.description }}</p>
                <p v-if="task.workScope"><strong>这次只改</strong> {{ task.workScope }}</p>
                <a v-if="taskFeature" class="text-button gutter-top" :href="`#projects/project/${task.projectId}/${taskFeature.id}`">
                  功能地图 · {{ taskFeature.name }} <Icon name="arrow" :size="15" />
                </a>
              </div>
            </header>
            <section v-if="taskInactive" class="panel project-next" aria-label="任务状态">
              <h2>{{ taskProject?.activity === 'archived' ? '项目已归档' : '任务' + taskAvailability(task) }}</h2>
              <a v-if="taskProject?.activity === 'archived'" class="button secondary" :href="'#projects/project/' + task.projectId">查看归档项目</a>
              <div v-else class="button-row">
                <button class="button primary" type="button" @click="manageActivity(task, 'task', 'active')">恢复任务</button>
                <button v-if="task.activity === 'paused'" class="button secondary" type="button" @click="manageActivity(task, 'task', 'archived')">归档任务</button>
              </div>
            </section>
            <fieldset :key="task.id" class="task-content" :disabled="taskInactive">
            <WorkflowPanel v-if="taskWorkflow && !taskInactive" :view="taskWorkflow" :managed-run="managedRun" :history="directionHistory" :format-time="formatTime" :busy="busy" :example="exampleTask"
              :awaiting-verification="workflowDeliveryPending(taskWorkflow)"
              :can-correct="canCorrect && Boolean(currentHandoff) && !exampleTask && taskWorkflow.stage !== 'accepted'"
              :action-label="taskNextAction?.label" :action-text="taskNextAction?.text" :steps="journeySteps" :step-index="journeyStep"
              @advance="advanceTask" @correct="correctTask">
              <template #secondary-action>
                <button v-if="taskNextAction?.label === '带回 AI 的结果'" class="text-button" type="button" :disabled="busy" @click="focusPanel('task-connection')">打开任务说明</button>
                <button v-else-if="taskNextAction?.label === '把说明复制给 AI'" class="text-button" type="button" :disabled="busy" @click="submitDelivery(currentHandoff)">带回 AI 的结果</button>
              </template>
              <template v-if="checksBeforeCandidate.length" #checks>
                <TaskChecks :checks="checksBeforeCandidate" :source-labels="evidenceSourceLabels" :action-label="checkActionLabel" :busy="busy" @act="followCheckAction" />
              </template>
            </WorkflowPanel>
            <section v-if="taskWorkflow?.dependsOn?.length" id="task-dependencies" tabindex="-1" class="panel detail-record space-top" aria-label="任务前置条件">
              <div class="record-title"><h2>前置条件</h2><a class="text-button" :href="`#projects/project/${task.projectId}/planning`">查看项目推进计划</a></div>
              <div v-for="id in taskWorkflow.dependsOn" :key="id" class="subline"><a class="text-button" :href="`#projects/task/${id}`">{{ data.tasks.find(item => item.id === id)?.title || '前置任务' }}</a><span class="badge" :class="taskWorkflow.unmetDependencyIds?.includes(id) ? 'badge-amber' : 'badge-green'">{{ taskWorkflow.unmetDependencyIds?.includes(id) ? '待验收' : '已验收' }}</span></div>
            </section>
            <div class="space-top">
              <section v-if="remainingCriteria.length" class="panel">
                  <header class="panel-header"><h2><Icon name="check" :size="18" />什么算完成</h2></header>
                  <ol class="criteria-list in-panel"><li v-for="criterion in remainingCriteria" :key="criterion">{{ criterion }}</li></ol>
              </section>
              <details v-if="!exampleTask && !['inbox', 'accepted', 'needs_changes'].includes(task.status)" id="task-connection" tabindex="-1" class="progressive-panel space-top">
                <summary><Icon name="run" :size="17" /><strong>交给 AI 与导入结果</strong></summary>
                <div class="progressive-body">
                  <AiConnectionHelp ref="aiConnection" :manual-available="!currentHandoff && !taskBlocked" :instructions="handoffInstructions"
                    :managed-configured="data.codexEnabled" :managed-available="canStartManaged" :busy="busy"
                    @manual="createHandoff" @start="startManagedCodex" @submit="submitDelivery(currentHandoff)" @copied="markInstructionsCopied" />
                </div>
              </details>
              <details v-if="taskDeliveries.length" class="progressive-panel space-top" :open="journeyStep === 2">
                <summary><Icon name="shield" :size="17" /><strong>{{ taskWorkflow?.stage === 'accepted' ? '已保存的验收结果' : '交付结果与验收' }}</strong></summary>
                <section id="task-delivery" class="panel" tabindex="-1">
                  <component v-for="delivery in taskDeliveries.slice().reverse()" :is="delivery.id === taskReviewDeliveryId ? 'article' : 'details'"
                    :id="`delivery-${delivery.id}`" :key="delivery.id" tabindex="-1" class="detail-record">
                    <summary v-if="delivery.id !== taskReviewDeliveryId">{{ alternateDeliveryLabel(delivery) }} · {{ deliveryLabel(delivery) }} · {{ formatTime(delivery.createdAt) }}</summary>
                    <div class="record-title"><h3>{{ delivery.summary || '交付报告' }}</h3></div>
                    <div v-if="delivery.artifact?.kind === 'git_commit'" class="gutter-top">
                      <p>{{ verifiedManagedDelivery(delivery) ? '受管测试已核对提交' : '提交号已登记，需在仓库核对' }} · <code>{{ delivery.artifact.commit.slice(0, 12) }}</code></p>
                    </div>
                    <div v-else-if="delivery.artifact?.kind === 'build_digest'" class="gutter-top">
                      <p>要检查的文件 · {{ delivery.artifact.label }} <code>{{ delivery.artifact.sha256.slice(0, 8) }}</code></p>
                      <p>从本机或交付对话取出这份文件，打开后按完成标准核对。</p>
                      <button class="text-button" type="button" :disabled="busy" @click="checkResultFile(delivery)">核对手中的文件</button>
                    </div>
                    <details v-if="delivery.artifact"><summary>查看版本信息</summary><pre>{{ JSON.stringify(delivery.artifact, null, 2) }}</pre></details>
                    <p v-if="managedVerificationPending(delivery)" class="muted gutter-top">托管交付已收到。复核提交与测试后，QJH DevHub 才会登记候选。</p>
                    <button v-else-if="delivery.artifact && !['accepted', 'needs_changes'].includes(task.status) && !taskCandidates.some(item => item.deliveryId === delivery.id) && delivery.handoffId === currentHandoff?.id" class="button primary button-small gutter-top" type="button" :disabled="busy || delivery.revision !== task.revision || taskBlocked" @click="reviewSelectedDelivery(delivery)">{{ task.currentCandidateId ? '改验这份回报' : '开始验收' }}</button>
                    <p v-else-if="delivery.handoffId !== currentHandoff?.id && !taskCandidates.some(item => item.deliveryId === delivery.id)" class="muted gutter-top">这份报告来自已更新的交接。请使用当前说明回传。</p>
                    <div v-else-if="!delivery.artifact && delivery.id === taskReviewDeliveryId && currentHandoff && !taskBlocked" class="gutter-top">
                      <p>这份报告没有可核对的交付产物。</p>
                      <button class="button primary button-small gutter-top" type="button" :disabled="busy" @click="submitDelivery(currentHandoff, delivery)">补交产物报告</button>
                    </div>
                    <section v-for="candidate in taskCandidates.filter(item => item.deliveryId === delivery.id)" :id="`candidate-${candidate.id}`" :key="candidate.id" tabindex="-1" class="candidate-card">
                      <div class="record-title">
                        <h4>{{ isCurrentCandidate(candidate) ? '本次验收' : '历史验收' }}</h4>
                        <span class="badge" :class="'badge-' + (statusColors[candidateStatus(candidate)] || 'neutral')">{{ candidateStatus(candidate) === 'ready' ? '可验收' : statusNames[candidateStatus(candidate)] || candidate.status }}</span>
                      </div>
                      <TaskChecks v-if="candidateChecks(candidate).length" :checks="candidateChecks(candidate)" :source-labels="evidenceSourceLabels"
                        :action-label="check => checkActionLabel(check, candidate)" :show-result="isExampleFixture(candidate)" :busy="busy" @act="check => followCheckAction(check, candidate)" />
                      <template v-else>
                        <div v-if="candidate.gate?.missing?.length" class="subline"><span class="muted">缺少通过证据</span><span>{{ candidate.gate.missing.join('、') }}</span></div>
                        <div v-if="candidate.gate?.blocked?.length" class="subline"><span class="muted">阻断项</span><span>{{ candidate.gate.blocked.join('、') }}</span></div>
                      </template>
                      <details v-if="data.evidence.some(item => item.candidateId === candidate.id)" class="gutter-top">
                        <summary>证据记录与附件</summary>
                        <div v-for="item in data.evidence.filter(entry => entry.candidateId === candidate.id)" :id="`evidence-${item.id}`" :key="item.id" class="subline" tabindex="-1">
                          <span class="badge" :class="'badge-' + (statusColors[item.result] || 'neutral')">{{ statusNames[item.result] }}</span><span>{{ item.criterion }}<small>来源 {{ evidenceSourceLabels[item.source] || '待补' }} · 环境 {{ item.environment || '待补' }}</small><small v-if="item.notes">{{ item.notes }}</small></span>
                          <div class="button-row"><a v-for="file in data.attachments.filter(entry => entry.evidenceId === item.id)" :key="file.id" class="text-button" :href="'/api/attachments/' + file.id">{{ file.filename }}</a><button v-if="isCurrentCandidate(candidate) && item.source !== managedEvidenceSource" class="text-button" type="button" @click="uploadEvidenceAttachment(item)">附证据文件</button></div>
                        </div>
                      </details>
                      <div v-for="decision in candidate.decisions" :key="decision.id" class="subline"><span class="badge" :class="decision.decision === 'accept' ? 'badge-green' : 'badge-red'">{{ decision.decision === 'accept' ? '人工接受' : '人工退回' }}</span><span>{{ decision.reason }}</span></div>
                      <div v-for="release in data.releases.filter(entry => entry.candidateId === candidate.id)" :key="release.id" class="subline"><span class="badge badge-blue">{{ releaseLabel(release.outcome) }}</span><span>{{ release.environment }} · {{ release.notes }}<small v-if="release.sourceRef">{{ release.sourceRef }}</small></span><time>{{ formatTime(release.observedAt) }}</time></div>
                      <div v-if="isCurrentCandidate(candidate) && candidate.status === 'pending'" class="button-row gutter-top">
                        <button type="button" class="button primary button-small" :disabled="busy || candidate.gate?.status !== 'ready' || taskBlocked" @click="decideCandidate(candidate, 'accept')">通过验收</button>
                        <button type="button" class="button secondary button-small" :disabled="busy" @click="decideCandidate(candidate, 'return')">退回修改</button>
                      </div>
                      <button v-else-if="!isCurrentCandidate(candidate) && candidate.status === 'pending' && delivery.handoffId === currentHandoff?.id && !['accepted', 'needs_changes'].includes(task.status)"
                        type="button" class="button secondary button-small gutter-top" :disabled="busy || taskBlocked" @click="reviewSelectedDelivery(delivery)">改验这份回报</button>
                      <details v-if="!exampleTask || (task.fixture && delivery.artifact?.content)" class="gutter-top">
                        <summary>验收详情与工具</summary>
                        <p class="muted">{{ candidate.label || '交付版本' }} · <code>{{ candidate.digest?.slice(0, 8) || candidate.id.slice(0, 8) }}</code></p>
                        <div class="button-row gutter-top">
                          <template v-if="isCurrentCandidate(candidate)">
                            <button v-if="task.fixture && delivery.artifact?.content" class="button secondary button-small" type="button" :disabled="busy" @click="quick('candidate.check', { id: candidate.id }, '合成检查结果已记录')">运行合成检查</button>
                            <button v-if="!isExampleFixture(candidate) && manualEvidenceCriteria.length && !candidateChecks(candidate).some(check => checkActionLabel(check, candidate) === '补充人工证据')" class="button secondary button-small" type="button" :disabled="busy" @click="addEvidence(candidate)">补充人工证据</button>
                            <button v-if="data.attachments.some(file => file.candidateId === candidate.id) && !candidateChecks(candidate).some(check => checkActionLabel(check, candidate) === '重新核验证据')" class="button secondary button-small" type="button" :disabled="busy" @click="verifyEvidence(candidate)">重新核验证据</button>
                            <button v-if="candidate.status === 'accepted' && !exampleTask" class="button secondary button-small" type="button" :disabled="busy" @click="currentHandoff ? correctTask() : confirmTask()">开始新一轮</button>
                          </template>
                          <button v-if="!exampleTask" class="button secondary button-small" type="button" :disabled="busy" @click="recordRelease(candidate)">记录发布观察</button>
                        </div>
                      </details>
                    </section>
                  </component>
                </section>
              </details>
              <details v-if="!exampleTask" class="progressive-panel space-top">
                <summary><Icon name="settings" :size="17" /><strong>任务设置与历史</strong></summary>
                <div class="detail-record">
                  <div class="detail-meta"><span>修订 {{ task.revision }}</span><span v-if="task.baselineRef">代码基线 <code>{{ task.baselineRef.slice(0, 12) }}</code></span>
                    <a v-if="task.ideaId" class="text-button" :href="'#ideas/idea/' + task.ideaId">来源想法<Icon name="arrow" :size="15" /></a>
                    <a v-if="sourceEngagement" class="text-button" :href="'#business/opportunity/' + sourceEngagement.opportunityId">委托范围<Icon name="arrow" :size="15" /></a>
                  </div>
                  <details v-if="task.activityHistory?.length" class="gutter-top"><summary>暂停、归档与恢复记录</summary><p v-for="(event, index) in task.activityHistory" :key="index">{{ taskAvailability({activity: event.to}) }} · {{ formatTime(event.at) }}</p></details>
                  <div class="button-row gutter-top">
                    <button v-if="!taskInactive && !taskProject?.onboardingExample" class="button secondary button-small" type="button" :disabled="busy" @click="manageActivity(task, 'task', 'paused')">暂停任务</button>
                    <button v-if="!taskInactive && task.status === 'inbox'" class="button secondary button-small" type="button" :disabled="busy" @click="renameDraft">修改任务标题</button>
                    <button v-if="!taskInactive && !taskProject?.onboardingExample" class="button secondary button-small" type="button" :disabled="busy" @click="manageActivity(task, 'task', 'archived')">归档任务</button>
                    <button v-if="task.status !== 'inbox'" class="button secondary button-small" type="button" :disabled="busy" @click="confirmTask">编辑任务</button>
                    <button v-if="taskFeatureOptions.length || taskProject?.structureMode === 'modular'" type="button" class="button secondary button-small" :disabled="busy" @click="chooseTaskFeature">{{ taskProject?.structureMode === 'modular' ? '修改功能与范围' : taskFeature ? '更改关联功能' : '关联功能' }}</button>
                    <button v-if="task.criteria?.length && !task.scopeHold && task.status !== 'inbox'" class="button secondary button-small" type="button" :disabled="busy" @click="changeCriterionRule">设置证据条件</button>
                    <button v-if="canCorrect && currentHandoff && taskWorkflow?.stage === 'accepted'" class="button secondary button-small" type="button" :disabled="busy" @click="correctTask()">调整方向</button>
                  </div>
                  <div v-for="rule in task.criterionRules" :key="rule.criterion" class="subline"><strong>{{ rule.criterion }}</strong><span>来源 {{ evidenceSourceLabels[rule.source] || '待补' }} · 环境 {{ rule.environment || '待补' }}{{ rule.requiresAttachment ? ' · 必须附证据' : '' }}</span></div>
                  <details v-if="task.history?.length" class="gutter-top"><summary>查看历史修订</summary><div v-for="item in task.history" :key="item.revision" class="subline"><strong>修订 {{ item.revision }}</strong><span>{{ item.title }}<small>{{ item.description }}</small><small>{{ item.criteria.join('、') }}</small></span><time>{{ formatTime(item.at) }}</time></div></details>
                </div>
              </details>
              <details v-if="!exampleTask && (taskHandoffs.length || task.status !== 'inbox')" class="progressive-panel space-top">
                <summary><Icon name="file" :size="17" /><strong>交接文件与 MCP 授权</strong></summary>
                <section id="task-handoff" class="panel" tabindex="-1">
                  <div class="detail-record">
                    <button type="button" class="button secondary button-small" :disabled="busy || task.status === 'inbox' || taskBlocked" @click="createHandoff"><Icon name="file" :size="16" />生成交接包</button>
                  </div>
                  <article v-for="handoff in taskHandoffs.slice().reverse()" :key="handoff.id" class="detail-record">
                    <div class="record-title"><h3>交接包 · 修订 {{ handoff.revision }}<span v-if="oldHandoff(handoff)" class="muted"> · 历史</span></h3><time>{{ formatTime(handoff.createdAt) }}</time></div>
                    <p v-if="handoff.featureContext" class="muted">功能 {{ handoff.featureContext.path.map(part => part.name).join(' / ') }} · {{ handoff.featureContext.codeRefs.length }}/{{ handoff.featureContext.totalCodeRefs }} 处代码引用</p>
                    <p v-if="handoff.workBoundary">这次只改 {{ handoff.workBoundary.workScope }}</p>
                    <details v-if="handoff.selectedContext?.length"><summary>查看随包资料（{{ handoff.selectedContext.length }}）</summary><div v-for="entry in handoff.selectedContext" :key="entry.id" class="subline"><strong>{{ entry.title }}</strong><span>{{ entry.notes }}<small>{{ entry.source }}</small></span></div></details>
                    <div class="button-row gutter-top">
                      <button class="button secondary button-small" type="button" @click="download('task-package.json', handoff)"><Icon name="download" :size="15" />保存 JSON</button>
                      <button class="button secondary button-small" type="button" :disabled="busy || oldHandoff(handoff) || taskBlocked" @click="submitDelivery(handoff)"><Icon name="upload" :size="15" />导入交付</button>
                      <button class="button secondary button-small" type="button" :disabled="busy || oldHandoff(handoff) || taskBlocked" @click="createGrant(handoff)"><Icon name="lock" :size="15" />生成 MCP 授权</button>
                    </div>
                    <div v-for="grant in data.grants.filter(item => item.handoffId === handoff.id)" :key="grant.id" class="subline">
                      <span>授权 {{ grant.id.slice(0, 8) }}</span><button class="text-button" type="button" :disabled="busy || Boolean(grant.revokedAt)" @click="quick('grant.revoke', { id: grant.id }, '授权已撤销')">{{ grant.revokedAt ? '已撤销' : '撤销' }}</button>
                    </div>
                  </article>
                </section>
              </details>
              <details v-if="!exampleTask && (data.codexEnabled || taskCodexRuns.length || task.fixture || taskRuns.length)" class="progressive-panel space-top">
                <summary><Icon name="history" :size="17" /><strong>本机运行与排查</strong></summary>
                <ManagedCodex :task="task" :runs="taskCodexRuns" :enabled="data.codexEnabled" :can-start="canStartManaged" :blocked="taskBlocked" :resume-blocked="managedCorrectionRequired" :busy="busy"
                  :next-task="nextEligibleTask" :follow-through-task="followThroughTask" :uncertain="Boolean(uncertainRun)" :blocking-task="blockingCodexTask" :format-time="formatTime"
                  @start="startManagedCodex" @cancel="cancelManagedCodex" @resume="resumeManagedCodex" @release="releaseOldCodexRun" @evidence="showManagedEvidence" />
                <section v-if="task.fixture || taskRuns.length" class="panel run-panel space-top">
                <header class="panel-header"><h2><Icon name="run" :size="18" />本机双角色运行</h2></header>
                <div class="detail-record">
                  <p>生成提案后交给审查角色，审核完成后进入交付列表。</p>
                  <button v-if="task.fixture" class="button secondary button-small gutter-top" type="button" :disabled="task.status === 'inbox' || taskBlocked" @click="createRun"><Icon name="plus" :size="15" />新建运行</button>
                  <p v-else class="gutter-top">编排仅开放给演示配置任务。</p>
                </div>
                <article v-for="run in taskRuns.slice().reverse()" :key="run.id" class="detail-record">
                  <div class="record-title"><h3>{{ run.mode === 'ollama' ? 'Ollama 本机模型' : '合成固定响应' }}</h3><span class="badge" :class="'badge-' + (statusColors[run.status] || 'neutral')">{{ statusNames[run.status] || run.status }}</span></div>
                  <time>{{ formatTime(run.createdAt) }}</time>
                  <p v-if="run.reason" class="muted">{{ run.reason }}</p>
                  <details v-if="run.input"><summary>查看输入预览</summary><pre>{{ JSON.stringify(run.input, null, 2) }}</pre></details>
                  <details v-for="step in run.steps" :key="step.id || step.role"><summary>{{ step.role === 'builder' ? 'Builder 提案' : 'Reviewer 审查' }}</summary><pre>{{ JSON.stringify(step.output, null, 2) }}</pre></details>
                  <div class="button-row gutter-top">
                    <button v-if="run.status === 'awaiting_approval'" class="button primary button-small" type="button" :disabled="busy" @click="quick('run.approve', { id: run.id }, '运行已批准')">批准运行</button>
                    <button v-if="['awaiting_approval', 'queued', 'running'].includes(run.status)" class="button secondary button-small" type="button" :disabled="busy" @click="quick('run.cancel', { id: run.id }, '运行已取消')">取消</button>
                    <button v-if="run.capacityUnconfirmed" class="button secondary button-small" type="button" :disabled="busy" @click="resumeProvider(run)">恢复派发</button>
                  </div>
                </article>
                </section>
              </details>
            </div>
            </fieldset>
          </template>
          <template v-else-if="project">
            <header class="page-heading project-heading">
              <div>
                <span v-if="seededProjectIds.has(project.id)" class="badge badge-neutral">合成示例</span>
                <h1>{{ project.name }}</h1>
                <p v-if="projectWorkflow?.goal || project.description">{{ projectWorkflow?.goal || project.description }}</p>
              </div>
              <details v-if="!projectArchived && !project.onboardingExample" class="project-management">
                <summary>项目管理</summary><div class="button-row">
                  <button class="text-button" type="button" :disabled="busy" @click="renameProject">重命名项目</button>
                  <button v-if="project.structureMode !== 'modular'" class="text-button" type="button" :disabled="busy" @click="enableModular">改为按功能推进</button>
                  <button class="text-button" type="button" :disabled="busy" @click="manageActivity(project, 'project', 'archived')">归档项目</button>
                </div>
                <details v-if="project.nameHistory?.length || project.activityHistory?.length"><summary>管理历史</summary>
                  <p v-for="(event,index) in project.nameHistory" :key="'n' + index">原名 {{ event.name }} · {{ formatTime(event.at) }}</p>
                  <p v-for="(event,index) in project.activityHistory" :key="'a' + index">{{ event.to === 'active' ? '恢复项目' : '归档项目' }} · {{ formatTime(event.at) }}</p>
                </details>
              </details>
              <div v-if="projectCounts.total" class="project-progress">
                <p><strong>{{ projectCounts.done }} / {{ projectCounts.total }}</strong> {{ projectCounts.label }}</p>
                <progress :value="projectCounts.done" :max="projectCounts.total" :aria-label="projectCounts.scope + '验收进度'"></progress>
              </div>
            </header>
            <section v-if="projectArchived" class="panel project-next space-bottom" aria-label="项目状态">
              <h2>项目已归档</h2><button class="button primary" type="button" @click="manageActivity(project, 'project', 'active')">恢复项目</button>
            </section>
            <nav class="project-sections" aria-label="项目页面">
              <a v-for="section in projectSections" :key="section.id" :class="{ 'project-section-active': projectSection === section.id }"
                :href="`#projects/project/${project.id}${section.path ? '/' + section.path : ''}`" :aria-current="projectSection === section.id ? 'page' : undefined">
                <Icon :name="section.icon" :size="16" />{{ section.label }}
              </a>
            </nav>
            <div v-if="projectSection === 'tasks'" class="project-task-view">
              <section v-if="project.structureMode === 'modular' && !projectTasks.length" class="panel project-next">
                <div><h2>先选一项功能</h2><p>按功能创建任务，每次交付一项可以检查的结果。</p></div>
                <a class="button primary" :href="'#projects/project/' + project.id + '/~map'">去功能地图</a>
              </section>
              <section v-else-if="!projectTasks.length" class="panel project-next">
                <div><h2>还没有任务</h2></div>
                <button v-if="!projectArchived" type="button" class="button primary" :disabled="busy" @click="createTask()"><Icon name="plus" :size="17" />添加第一项任务</button>
              </section>
              <section v-else class="panel project-task-list" aria-labelledby="project-tasks-title">
                <header class="panel-header"><h2 id="project-tasks-title">项目任务</h2><button v-if="!projectArchived" type="button" class="button secondary button-small" :disabled="busy" @click="createTask()"><Icon name="plus" :size="15" />添加任务</button></header>
                <div v-if="projectTasks.length" class="detail-record"><input v-model="taskQuery" class="memory-search" type="search" maxlength="140" aria-label="搜索项目任务" placeholder="搜索任务、功能、交付或验收记录" /></div>
                <p v-if="matchingTaskIds?.size === 0" class="empty" role="status">没有匹配的任务</p>
                <template v-for="group in projectTaskGroups" :key="group.label">
                  <h3 class="project-task-group">{{ group.label }}<span>{{ group.count }}</span></h3>
                  <template v-for="entry in group.entries" :key="entry.task.id">
                    <div v-if="!projectArchived && featuredTaskId === entry.task.id" class="queue-row project-focus-row">
                      <span class="row-label"><b>{{ entry.task.title }}</b><small v-if="taskHistoryHits.has(entry.task.id)">{{ taskHistoryHits.get(entry.task.id) }}</small></span>
                      <span v-if="entry.progress.label !== group.label && ['red', 'amber'].includes(entry.progress.tone)" class="badge" :class="'badge-' + entry.progress.tone">{{ entry.progress.label }}</span>
                      <a class="button primary" :href="'#projects/task/' + entry.task.id + (entry.progress.action === '打开任务说明' ? '/handoff' : '')">{{ project.onboardingExample ? '打开示例任务' : entry.progress.action }}<Icon name="arrow" :size="15" /></a>
                    </div>
                    <a v-else class="queue-row" :href="'#projects/task/' + entry.task.id">
                      <span class="row-label"><b>{{ entry.task.title }}</b><small v-if="taskHistoryHits.has(entry.task.id)">{{ taskHistoryHits.get(entry.task.id) }}</small></span>
                      <span v-if="entry.progress.label !== group.label" class="badge" :class="'badge-' + entry.progress.tone">{{ entry.progress.label }}</span><Icon name="chevron" :size="16" class="row-arrow" />
                    </a>
                  </template>
                  <div v-if="group.entries.length < group.count" class="detail-record"><button class="text-button" type="button" @click="taskLimits[group.label] = group.entries.length + taskPageSize">继续显示{{ group.label }}任务（还有 {{ group.count - group.entries.length }} 项）</button></div>
                </template>
                <details v-if="matchingInactive.length" :open="Boolean(matchingTaskIds)" class="detail-record">
                  <summary>暂停与归档（{{ matchingInactive.length }}）</summary>
                  <a v-for="item in matchingInactive" :key="item.id" class="queue-row" :href="'#projects/task/' + item.id">
                    <span class="row-label"><b>{{ item.title }}</b></span><span class="badge badge-neutral">{{ taskAvailability(item) }}</span>
                  </a>
                </details>
              </section>
            </div>
            <div v-else-if="projectSection === 'planning'">
              <ProjectPlan :project="project" :view="projectWorkflow?.planning" :tasks="projectTasks" :task-workflow="workflowByTask"
                :busy="busy || projectArchived" :open-form="openForm" :perform-action="action" @new-task="createTask()" />
            </div>
            <div v-else-if="projectSection === 'map'">
              <CodeMap :key="project.id" :project-id="project.id" :modular="project.structureMode === 'modular'" :initial-feature-id="selectedFeature" :features="data.features" :code-links="data.codeLinks"
                :tasks="data.tasks" :task-workflow="workflowByTask" :busy="busy || projectArchived" :open-form="openForm" :perform-action="action" :quick-action="quick" :notify="showNotice" @create-task="createTask" />
            </div>
            <div v-else class="project-records">
            <section class="panel" aria-label="项目资料与决定">
              <header class="panel-header"><h2><Icon name="file" :size="18" />项目资料</h2><button v-if="!projectArchived" class="button secondary button-small" type="button" @click="addMemory()">添加资料</button></header>
              <div v-if="projectMemory.length || memoryQuery" class="detail-record"><input v-model="memoryQuery" class="memory-search" type="search" maxlength="100" aria-label="搜索项目资料" placeholder="搜索标题、内容或来源" /></div>
              <div v-if="!projectMemory.length" class="empty">{{ memoryQuery ? '没有匹配的资料' : '暂无资料' }}</div>
              <article v-for="entry in projectMemory" :key="entry.id" class="detail-record">
                <div class="record-title"><h3>{{ entry.title }}</h3><span class="badge" :class="entry.supersededBy ? 'badge-neutral' : 'badge-blue'">{{ entry.supersededBy ? '已替代' : memoryKinds.find(kind => kind.value === entry.kind)?.label }}</span></div>
                <p>{{ entry.notes }}</p><small>{{ entry.source }} · {{ formatTime(entry.observedAt) }}{{ entry.validUntil ? ' · 有效至 ' + formatTime(entry.validUntil) : '' }}{{ entry.shareInHandoff ? ' · 可手动选入交接' : ' · 仅工作台' }}</small>
                <div v-if="!projectArchived && !entry.supersededBy" class="button-row gutter-top"><button class="text-button" type="button" @click="addMemory(entry)">添加替代记录</button></div>
              </article>
            </section>
            <section class="panel" aria-label="发布记录">
              <header class="panel-header"><h2><Icon name="shield" :size="18" />环境发布记录</h2><button class="button secondary button-small" type="button" :disabled="busy" @click="recordRelease()">补录历史观察</button></header>
              <div v-if="!environmentRecords.length" class="empty">暂无观察记录</div>
              <article v-for="item in environmentRecords" :key="item.environment" class="detail-record">
                <h3>{{ item.environment }}</h3>
                <component v-for="group in item.groups" :key="group.label" :is="group.history ? 'details' : 'section'" class="release-facts">
                  <summary v-if="group.history">{{ group.label }}</summary>
                  <h4 v-else>{{ group.label }} <span v-if="group.conflict" class="badge badge-red">观察冲突</span></h4>
                  <p v-if="!group.rows.length" class="muted">暂无发布或回滚记录</p>
                  <div v-for="event in group.rows" :key="event.id" class="release-fact">
                    <div><span class="badge badge-neutral">{{ releaseLabel(event.outcome ?? event.status) }}</span>
                      <strong v-if="event.runningVersion">运行版本 · {{ event.runningVersion }}</strong></div>
                    <p>{{ event.notes }}</p>
                    <small><time>{{ releaseClock.format(new Date(event.observedAt ?? event.createdAt)) }}</time><template v-if="event.sourceRef"> · {{ event.sourceRef }}</template> ·
                      <a v-if="candidateRefs.has(event.candidateId)" class="text-button" :href="'#projects/task/' + candidateRefs.get(event.candidateId).taskId">关联候选 {{ candidateRefs.get(event.candidateId).label || event.candidateId }}</a><template v-else>候选未知</template>
                    </small>
                  </div>
                </component>
              </article>
            </section>
            </div>
          </template>
          <section v-else-if="route.kind" class="panel project-next">
            <div><h1>找不到{{ route.kind === 'task' ? '任务' : '项目' }}</h1></div>
            <a class="button primary" href="#projects">返回我的项目<Icon name="arrow" :size="17" /></a>
          </section>
          <template v-else>
            <header class="page-heading"><h1>我的项目</h1><button type="button" class="button primary" :disabled="busy" @click="createProject"><Icon name="plus" :size="18" />创建项目</button></header>
            <div v-if="!personalProjects.length" class="panel project-next"><div><h2>{{ archivedProjects.length ? '当前没有进行中的项目' : '还没有自己的项目' }}</h2></div><button v-if="!archivedProjects.length" type="button" class="button secondary" :disabled="busy" @click="openExample">体验账单示例</button></div>
            <div v-else class="project-grid">
              <a v-for="item in personalProjects" :key="item.id" class="project-card" :href="'#projects/project/' + item.id">
                <div class="record-title"><span class="tone-icon sky"><Icon name="project" :size="20" /></span><Icon name="arrow" :size="17" class="row-arrow" /></div><h2>{{ item.name }}</h2><p v-if="projectEntries.get(item.id)?.goal">{{ projectEntries.get(item.id).goal }}</p>
                <div class="record-title"><span>{{ projectEntries.get(item.id)?.acceptedCount ?? 0 }} / {{ projectEntries.get(item.id)?.taskCount ?? 0 }} 项任务已验收</span></div>
              </a>
            </div>
            <details v-if="archivedProjects.length" class="progressive-panel space-top">
              <summary><Icon name="project" :size="17" /><strong>已归档项目（{{ archivedProjects.length }}）</strong></summary>
              <a v-for="item in archivedProjects" :key="item.id" class="queue-row" :href="'#projects/project/' + item.id"><span class="row-label"><b>{{ item.name }}</b></span><Icon name="chevron" :size="16" /></a>
            </details>
            <details v-if="sampleProjects.length" class="progressive-panel space-top">
              <summary><Icon name="flask" :size="17" /><strong>合成示例</strong></summary>
              <a v-for="item in sampleProjects" :key="item.id" class="queue-row" :href="'#projects/project/' + item.id">
                <span class="tone-icon lavender"><Icon name="project" :size="17" /></span><span class="row-label"><b>{{ item.name }}</b></span><Icon name="chevron" :size="16" class="row-arrow" />
              </a>
            </details>
          </template>
        </template>
      </main>
    </div>
  </div>

  <ActionForm v-if="form && auth === 'ready'" :key="form.title" :form="form" :busy="busy" :error="formError" @submit="submitForm" @close="closeForm" />
  <div v-if="notice" class="toast" role="status"><span><Icon name="check" :size="15" /></span>{{ notice }}</div>
</template>
