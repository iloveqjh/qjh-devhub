export const handoffWorkOrder = [
  '先核对当前任务、完成标准、代码基线和实际授权范围。收到方向调整时，以当前修订为准。',
  '动手前说明打算怎么做、判断依据和下一项检查。遇到会影响结果的范围或规则疑问，先说明卡点。',
  '在授权范围内执行，记录实际改动、运行过的检查、实际结果及待核对的内容。',
  '用当前交接回传实际结果。负责人随后核对证据并决定是否验收。',
].map((step, index) => `${index + 1}. ${step}`).join('\n')

const artifactGuide = 'Git 提交格式为 {"kind":"git_commit","commit":"完整的真实提交编号"}，构建产物格式为 {"kind":"build_digest","label":"实际构建名称","sha256":"文件的完整 SHA-256"}。'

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

export function manualHandoffInstructions(handoff, supplementOf, replacementId) {
  const summary = '写实际改动。逐项注明检查通过、失败或未运行，以及仍需核对什么。'
  const output = {
    schemaVersion: 1, handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId,
    revision: handoff.revision, inputDigest: handoff.inputDigest,
    reportId: replacementId || (supplementOf ? `supplement-${supplementOf}` : `manual-${handoff.id}`), summary,
  }
  if (replacementId) return [
    `请为 QJH DevHub 任务「${handoff.title}」重发更正后的报告。旧报告编号已被占用，请保留下面的新编号。`,
    '保留其他标识值，替换 summary。有实际产物时添加 artifact。' + artifactGuide,
    JSON.stringify(output, null, 2),
  ].join('\n\n')
  if (supplementOf) return [
    `请为 QJH DevHub 任务「${handoff.title}」补交当前修订的产物。`,
    '请基于已经完成的工作填写实际产物，保留下面的所有标识值，替换 summary，并添加 artifact。' + artifactGuide,
    JSON.stringify(output, null, 2),
  ].join('\n\n')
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
  const priorProgress = handoff.correction?.revision === handoff.revision && handoff.correction.priorProgress
  return [
    `请处理 QJH DevHub 任务「${handoff.title}」。`,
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
        return '前置任务 ' + taskId + (commit ? ' · 提交 ' + commit : '')
      }),
    ].join('\n'),
    handoff.description && `任务背景和限制\n${handoff.description}`,
    handoff.correction?.revision === handoff.revision && handoff.correction.direction && `本轮方向调整\n${handoff.correction.direction}${handoff.correction.reason ? '\n调整原因：' + handoff.correction.reason : ''}`,
    `完成标准\n${handoff.criteria.map(item => `- ${item}`).join('\n')}`,
    priorProgress && `上一轮回报（修订 ${priorProgress.revision}，供核对）\n${priorProgress.summary}${priorProgress.artifact ? '\n上一轮引用：' + (priorProgress.artifact.commit || priorProgress.artifact.label || priorProgress.artifact.path) : ''}`,
    handoff.baselineRef && `代码起点：${handoff.baselineRef}`,
    rules && `验收证据要求\n${rules}`,
    code && `任务关联的代码位置\n${code}${omitted > 0 ? '\n完整功能地图另有 ' + omitted + ' 个关联位置。' : ''}`,
    context && `随任务提供的资料\n${context}`,
    `工作顺序\n${handoffWorkOrder}\n请在当前对话说明做法和卡点，并把实际执行和检查写入交付报告的 summary。`,
    '请按下面的 JSON 格式返回，保留所有标识值并替换 summary。有可核对的产物时添加 artifact。' + artifactGuide,
    JSON.stringify(output, null, 2),
  ].filter(Boolean).join('\n\n')
}
