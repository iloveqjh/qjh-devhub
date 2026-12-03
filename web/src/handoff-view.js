export const handoffWorkOrder = [
  '先核对当前任务、完成标准、代码基线和实际授权范围。收到方向调整时，以当前修订为准。',
  '动手前说明打算怎么做、判断依据和下一项检查。遇到会影响结果的范围或规则疑问，先说明卡点。',
  '在授权范围内执行，记录实际改动、运行过的检查、实际结果及待核对的内容。',
  '用当前交接回传实际结果。负责人随后核对证据并决定是否验收。',
].map((step, index) => `${index + 1}. ${step}`).join('\n')

export const diagnosisOutcomeLabels = { investigating: '排查中', blocked: '遇到阻碍', resolved: '报告问题已解决' }

export function diagnosisInstructions(round) {
  const identity = JSON.stringify({ projectId: round.projectId, handoffId: round.handoffId })
  const ids = `${round.projectId} ${round.handoffId}`
  return [
    `请接续 QJH DevHub 当前任务的深度排查（修订 ${round.revision}）。支持项目 Skill 时，使用 $devhub-deep-diagnosis（DevHub 源码库 .agents/skills/devhub-deep-diagnosis/SKILL.md）。`,
    `使用一种已授权的连接。先读取排查上下文。只有 active 为 true 且 round.id 等于 ${round.id} 时继续读取交接。轮次变化时向负责人获取当前指令。`,
    `MCP\n读取排查上下文 get_diagnosis_context(${identity})\n读取交接 get_handoff(${identity})\n回报 report_direction`,
    `本机命令（从 DevHub 安装或源码目录运行）\nnode src/agent-handoff.mjs diagnosis ${ids}\nnode src/agent-handoff.mjs read ${ids}\n将方向报告保存为 UTF-8 的 diagnosis-report.json，再运行\nnode src/agent-handoff.mjs report-direction diagnosis-report.json`,
    '在当前任务范围内检查实际现象、可能原因与可复核的证据。说明哪些结论有依据、还有哪些问题待查，以及下一项可以执行的检查。',
    `回报时，任务标识、revision 和 inputDigest 使用刚读取的交接值。填写 reportId、approach、reason 和 nextAction，附带 diagnosis.roundId=${round.id}，outcome 选 investigating（排查中）、blocked（遇到阻碍）或 resolved（报告已解决）。需要引用证据时，再次读取排查上下文，把实际的 {kind,id} 放进 diagnosis.evidence。内容相同的重试沿用 reportId。`,
    '需要负责人决定时，填写 decision.question 和可选的 decision.options。通过 get_owner_decisions 或本机 diagnosis 命令查看答复。用同一交接的 submit_delivery 或本机 submit 回传实际产物，由负责人验收。',
  ].join('\n\n')
}

const artifactGuide = 'Git 提交格式为 {"kind":"git_commit","commit":"完整的真实提交编号"}，构建产物格式为 {"kind":"build_digest","label":"实际构建名称","sha256":"文件的完整 SHA-256"}。'

export function localHandoffProgress(handoff, grants, audit, deliveries, now) {
  const scoped = grants.filter(grant => grant.handoffId === handoff.id && !grant.codexRunId)
  const active = new Set(scoped.filter(grant => !grant.revokedAt && Date.parse(grant.expiresAt) > now).map(grant => grant.id))
  const receipt = deliveries.findLast(item => item.source === 'agent' && item.handoffId === handoff.id &&
    item.revision === handoff.revision && scoped.some(grant => grant.id === item.sourceIdentity))
  if (receipt) return { label: '已收到 AI 回传', deliveryId: receipt.id }
  if (active.size) {
    const read = audit.some(item => item.action === 'handoff.read' && item.actor === 'agent' &&
      item.target === handoff.id && active.has(item.actorId))
    return { label: read ? 'AI 已读取，等待回传' : '等待 AI 读取', active: true }
  }
  return { label: scoped.length ? '授权已失效' : '未授权' }
}

export function localHandoffInstructions(handoff, port, grantId) {
  return [
    `在本机运行 QJH DevHub 安装或源码目录下的脚本。若正在用户的业务工作区，请把以下脚本换为实际的绝对路径。负责人通过进程环境提供短期授权，DEVHUB_PORT 应是 ${port}。`,
    `node src/agent-handoff.mjs read ${handoff.projectId} ${handoff.id}`,
    `若读取失败，用 node src/agent-handoff.mjs check ${handoff.projectId} ${handoff.id} 核对这份交接的授权和修订。若普通终端能访问，而当前客户端连不上本机端口，改用已配置的 DevHub MCP 读取同一任务。授权已失效时，请负责人为当前交接重新授权。`,
    `按读取到的当前交接工作。\n${handoffWorkOrder}`,
    '在临时目录写一份 UTF-8 的 report.json，按下方模板填写。保留任务标识；有实际产物时添加 artifact。' + artifactGuide,
    reportTemplate(handoff, null, `local-${grantId}`),
    'node src/agent-handoff.mjs submit "<report.json 的实际路径>"',
    '回传超时先在任务页核对这份报告是否已入库。重试原样报告时保留 reportId，内容变化用新编号。收到 deliveryId 后把编号告知负责人。',
  ].join('\n\n')
}

const fileLimit = 50 * 1024 * 1024

async function sha256(bytes) {
  const result = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function localFileArtifact(file) {
  if (!(file instanceof File) || file.size === 0 || file.size > fileLimit) throw new Error('请选择一个非空且不超过 50 MiB 的成品文件。')
  const label = file.name.trim().slice(0, 160).trim() || '交付文件'
  const hash = await sha256(await file.arrayBuffer())
  return { kind: 'build_digest', label, sha256: hash }
}

export async function localFileDelivery(handoff, file) {
  const artifact = await localFileArtifact(file)
  const identity = await sha256(new TextEncoder().encode(JSON.stringify([artifact.label, artifact.sha256])))
  return {
    schemaVersion: 1, handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId, revision: handoff.revision,
    inputDigest: handoff.inputDigest, reportId: 'file-' + identity,
    summary: '负责人登记文件「' + artifact.label + '」。', artifact,
  }
}

function reportTemplate(handoff, supplementOf, replacementId) {
  const summary = '写实际改动。逐项注明检查通过、失败或未运行，以及仍需核对什么。'
  return JSON.stringify({
    schemaVersion: 1, handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId,
    revision: handoff.revision, inputDigest: handoff.inputDigest,
    reportId: replacementId || (supplementOf ? `supplement-${supplementOf}` : `manual-${handoff.id}`), summary,
  }, null, 2)
}

export function manualReportInstructions(handoff, supplementOf, replacementId) {
  const output = reportTemplate(handoff, supplementOf, replacementId)
  if (replacementId) return [
    `请为 QJH DevHub 任务「${handoff.title}」重发更正后的报告。旧报告编号已被占用，请保留下面的新编号。`,
    '保留其他标识值，替换 summary。有实际产物时添加 artifact。' + artifactGuide,
    output,
  ].join('\n\n')
  if (supplementOf) return [
    `请为 QJH DevHub 任务「${handoff.title}」补交当前修订的产物。`,
    '请基于已经完成的工作填写实际产物，保留下面的所有标识值，替换 summary，并添加 artifact。' + artifactGuide,
    output,
  ].join('\n\n')
  return [
    '请把这轮实际完成的工作和检查结果按下面格式重发。保留所有标识值，替换 summary。有实际产物时添加 artifact。' + artifactGuide,
    output,
  ].join('\n\n')
}

export function manualHandoffInstructions(handoff, supplementOf, replacementId) {
  if (supplementOf || replacementId) return manualReportInstructions(handoff, supplementOf, replacementId)
  const context = handoff.selectedContext?.map(item => [`${item.title}：${item.notes}`, item.source && `来源：${item.source}`, item.observedAt].filter(Boolean).join(' · ')).join('\n')
  const references = handoff.featureContext?.codeRefs ?? []
  const code = references.map(item => {
    const lines = item.lineStart ? ':' + item.lineStart + (item.lineEnd && item.lineEnd !== item.lineStart ? '-' + item.lineEnd : '') : ''
    const location = (item.repository ? item.repository + '/' : '') + item.path + lines
    return '- ' + [location, item.symbol, item.gitRef, item.note].filter(Boolean).join(' · ')
  }).join('\n')
  const omitted = (handoff.featureContext?.totalCodeRefs ?? references.length) - references.length
  const rules = (handoff.criterionRules ?? []).map(rule => {
    const source = { owner_observation: '负责人观察', local_check: '合成内置检查', local_codex_verifier: 'QJH DevHub 受管复跑' }[rule.source] || rule.source
    return `- ${rule.criterion}：${source}，环境 ${rule.environment}${rule.requiresAttachment ? '，须附证据文件' : ''}`
  }).join('\n')
  const goal = handoff.planningContext?.goal || handoff.projectContext?.goal
  const feature = handoff.featureContext?.path?.map(item => item.name).join(' / ')
  const correction = handoff.correction?.revision === handoff.revision ? handoff.correction : null
  const priorProgress = correction?.priorProgress
  const returnedReview = correction?.returnedReview
  return [
    `请处理 QJH DevHub 任务「${handoff.title}」 · 修订 ${handoff.revision}。`,
    handoff.projectContext?.name && `所属项目：${handoff.projectContext.name}`,
    goal && `项目目标\n${goal}`,
    handoff.planningContext?.inScope && `${handoff.workBoundary ? '项目计划范围（背景）' : '本轮范围'}\n${handoff.planningContext.inScope}`,
    handoff.planningContext?.outOfScope && `项目计划排除\n${handoff.planningContext.outOfScope}`,
    feature && `关联功能：${feature}`,
    handoff.workBoundary && `本次修改范围\n${handoff.workBoundary.workScope}\n只完成下列验收项对应的改动。需要修改其他功能时，说明依赖和影响，交由负责人另行确认。`,
    handoff.workBoundary?.mode === 'integration' && [
      '联调以前置任务当前已验收的版本为准。只做连接和验证，各功能本身的改动留在其独立任务。',
      ...handoff.workBoundary.dependencies.map(({ taskId }) => {
        const commit = handoff.planningContext?.dependencyCommits.find(entry => entry.taskId === taskId)?.commit
        const title = handoff.planningContext?.dependencyTitles?.find(entry => entry.taskId === taskId)?.title
        const candidateId = handoff.planningContext?.dependencyCandidates?.find(entry => entry.taskId === taskId)?.candidateId
        return '- ' + (title || '前置任务') + ' · ' + taskId
          + (commit ? ' · 提交 ' + commit : candidateId ? ' · 验收候选 ' + candidateId : '')
      }),
    ].join('\n'),
    handoff.description && `任务背景和限制\n${handoff.description}`,
    correction?.direction && `本轮方向调整\n${correction.direction}${correction.reason ? '\n调整原因：' + correction.reason : ''}`,
    correction?.retainedConstraints?.length && `明确沿用的要求\n${correction.retainedConstraints.map(line => '- ' + line).join('\n')}`,
    `完成标准\n${handoff.criteria.map(item => `- ${item}`).join('\n')}`,
    returnedReview?.failedChecks.length && [
      `前一候选的失败证据（修订 ${returnedReview.revision}，仅供退修）`,
      ...returnedReview.failedChecks.map(check => '- ' + [check.criterion, check.environment, check.reason].filter(Boolean).join(' · ')),
      ...returnedReview.attachments.map(file => `- 附件：${file.filename}（${file.id}）`),
      returnedReview.attachments.length ? '连接 MCP 时可用 get_review_attachment 读取已分享的附件。手工交接时由负责人单独提供文件。' : '',
    ].filter(Boolean).join('\n'),
    priorProgress && `上一轮回报（修订 ${priorProgress.revision}，供核对）\n${priorProgress.summary}${priorProgress.artifact ? '\n上一轮引用：' + (priorProgress.artifact.commit || priorProgress.artifact.label || priorProgress.artifact.path) : ''}`,
    handoff.baselineRef && `代码起点：${handoff.baselineRef}`,
    rules && `验收证据要求\n${rules}`,
    code && `任务关联的代码位置\n${code}${omitted > 0 ? '\n完整功能地图另有 ' + omitted + ' 个关联位置。' : ''}`,
    context && `随任务提供的资料\n${context}`,
    `工作顺序\n${handoffWorkOrder}\n请在当前对话说明做法和卡点，并把实际执行和检查写入交付报告的 summary。`,
    '请按下面的 JSON 格式返回，保留所有标识值并替换 summary。有可核对的产物时添加 artifact。' + artifactGuide,
    reportTemplate(handoff),
  ].filter(Boolean).join('\n\n')
}
