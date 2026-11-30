export const handoffWorkOrder = [
  '先核对当前任务、完成标准、代码基线和实际授权范围。收到方向调整时，以当前修订为准。',
  '动手前说明打算怎么做、判断依据和下一项检查。遇到会影响结果的范围或规则疑问，先说明卡点。',
  '在授权范围内执行，记录实际改动、运行过的检查、实际结果及待核对的内容。',
  '用当前交接回传实际结果。负责人随后核对证据并决定是否验收。',
].map((step, index) => `${index + 1}. ${step}`).join('\n')

export function manualHandoffInstructions(handoff) {
  const output = {
    schemaVersion: 1, handoffId: handoff.id, projectId: handoff.projectId, taskId: handoff.taskId,
    revision: handoff.revision, inputDigest: handoff.inputDigest, reportId: `manual-${handoff.id}`, summary: '填写实际完成情况',
  }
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
  return [
    `请处理 QJH DevHub 任务「${handoff.title}」。`,
    handoff.projectContext?.name && `所属项目：${handoff.projectContext.name}`,
    goal && `项目目标\n${goal}`,
    handoff.planningContext?.inScope && `本轮范围\n${handoff.planningContext.inScope}`,
    handoff.planningContext?.outOfScope && `本轮排除\n${handoff.planningContext.outOfScope}`,
    feature && `关联功能：${feature}`,
    handoff.description && `任务背景和限制\n${handoff.description}`,
    handoff.correction?.revision === handoff.revision && handoff.correction.direction && `本轮方向调整\n${handoff.correction.direction}${handoff.correction.reason ? '\n调整原因：' + handoff.correction.reason : ''}`,
    `完成标准\n${handoff.criteria.map(item => `- ${item}`).join('\n')}`,
    handoff.baselineRef && `代码起点：${handoff.baselineRef}`,
    rules && `验收证据要求\n${rules}`,
    code && `任务关联的代码位置\n${code}${omitted > 0 ? '\n完整功能地图另有 ' + omitted + ' 个关联位置。' : ''}`,
    context && `随任务提供的资料\n${context}`,
    `工作顺序\n${handoffWorkOrder}\n请在当前对话说明做法和卡点，并把实际执行和检查写入交付报告的 summary。`,
    '请按下面的 JSON 格式返回，保留所有标识值并替换 summary。有可核对的产物时添加 artifact。Git 提交格式为 {"kind":"git_commit","commit":"完整的真实提交编号"}，构建产物格式为 {"kind":"build_digest","label":"实际构建名称","sha256":"文件的完整 SHA-256"}。',
    JSON.stringify(output, null, 2),
  ].filter(Boolean).join('\n\n')
}
