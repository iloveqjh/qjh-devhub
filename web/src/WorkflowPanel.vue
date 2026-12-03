<script setup>
import Icon from './Icon.vue'
import { codexPhase, codexStatus } from './codex-view'

defineProps({
  view: { type: Object, required: true },
  history: { type: Array, default: () => [] },
  busy: Boolean,
  formatTime: { type: Function, required: true },
  canCorrect: Boolean,
  actionLabel: String,
  actionText: String,
  steps: { type: Array, default: () => [] },
  stepIndex: Number,
  managedRun: Object,
  awaitingVerification: Boolean,
  example: Boolean,
})
defineEmits(['advance', 'correct'])

const sources = { agent: 'AI 回传', owner: '本人记录', devhub: 'QJH DevHub 记录', owner_observation: '人工观察', local_check: '合成内置检查',
  local_codex_verifier: 'QJH DevHub 受管测试', intake_independent_reviewer: '独立 Codex 复查' }
const actionLabels = { confirm: '确认任务', handoff: '打开任务说明', delivery: '查看交付结果', evidence: '核对验收证据', review: '查看验收', managed: '查看 Codex 运行', release: '记录发布观察', dependencies: '查看前置条件' }
function sourceLabel(source) {
  return sources[source] || '工作台记录'
}
function nextActionLabel(view) {
  if (view.stage === 'dependency_changed') return '确认新修订'
  if (view.stage === 'scope_hold') return '确认新范围'
  if (view.stage === 'needs_changes') return '确认修改要求'
  return actionLabels[view.nextTarget] || '查看下一步'
}
function taskStageLabel(view, managedRun) {
  if (view.boundaryIssue && view.stage !== 'scope_hold') return {
    leaf: '待拆分到具体功能', scope: '待确认修改范围', integration: '待设置联调前置', changed: '待更新功能边界',
  }[view.boundaryIssue]
  const runtime = codexStatus[managedRun?.status]
  return view.stage === 'waiting' && runtime ? `Codex ${runtime[0]}` : view.label
}
</script>

<template>
  <section class="panel workflow" aria-label="当前进度">
      <div class="workflow-focus">
        <div>
          <div class="workflow-heading">
            <h2>{{ taskStageLabel(view, managedRun) }}</h2><span v-if="example" class="badge badge-neutral">合成示例</span>
          </div>
          <p v-if="actionText || awaitingVerification" class="workflow-next">{{ actionText || 'QJH DevHub 正在复核提交和测试。' }}</p>
        </div>
        <div class="button-row">
          <button v-if="view.nextTarget || actionLabel" type="button" class="button primary" :disabled="busy" @click="$emit('advance')">{{ actionLabel || nextActionLabel(view) }}</button>
          <slot name="secondary-action" />
          <button v-if="canCorrect" type="button" class="text-button" :disabled="busy" @click="$emit('correct')">调整方向</button>
        </div>
      </div>
      <ol v-if="steps.length" class="task-journey workflow-steps" aria-label="任务步骤">
        <li v-for="(step, index) in steps" :key="step" :aria-current="index === stepIndex ? 'step' : undefined" :class="{ 'journey-done': index < stepIndex }">
          <span class="journey-mark" aria-hidden="true"><Icon v-if="index < stepIndex" name="check" :size="13" /><template v-else>{{ index + 1 }}</template></span>
          {{ step }}
        </li>
      </ol>
      <div v-if="$slots.checks" class="workflow-checks"><slot name="checks" /></div>
      <component v-if="view.latestDirection || view.latestCorrection || view.observations?.length || managedRun" :is="example ? 'details' : 'div'" :class="{ 'workflow-history': example }">
      <summary v-if="example">查看示例过程</summary>
      <div class="workflow-columns" :class="{ 'workflow-single-column': example || !(view.latestDirection || view.latestCorrection) || !(view.observations?.length || managedRun) }">
        <section v-if="!example && (view.latestDirection || view.latestCorrection)" :aria-label="view.latestDirection ? 'AI 工作说明' : '你的方向调整'">
          <h3><Icon name="idea" :size="17" />{{ view.latestDirection ? 'AI 打算怎么做' : '你的方向调整' }}</h3>
          <template v-if="view.latestDirection">
            <p>{{ view.latestDirection.approach }}</p>
            <p v-if="view.latestDirection.nextAction" class="workflow-follow"><strong>{{ view.stage === 'waiting' ? 'AI 计划的下一步' : '当时计划的下一步' }}</strong> {{ view.latestDirection.nextAction }}</p>
            <time v-if="view.latestDirection.createdAt" :datetime="view.latestDirection.createdAt">{{ formatTime(view.latestDirection.createdAt) }}</time>
            <p v-if="view.latestDirection.answer" class="workflow-follow"><strong>你已答复</strong> {{ view.latestDirection.answer.text }}</p>
            <details v-if="view.latestDirection.reason || view.latestDirection.assumptions?.length" class="workflow-details">
              <summary>查看依据与假设</summary>
              <p v-if="view.latestDirection.reason">{{ view.latestDirection.reason }}</p>
              <ul v-if="view.latestDirection.assumptions?.length"><li v-for="(assumption, index) in view.latestDirection.assumptions" :key="index">{{ assumption }}</li></ul>
            </details>
          </template>
          <div v-if="view.latestCorrection" :class="{ 'workflow-correction': view.latestDirection }">
            <small>{{ view.latestDirection ? '你的方向调整 · ' : '' }}修订 {{ view.latestCorrection.revision }}</small>
            <p>{{ view.latestCorrection.direction }}</p>
            <small v-if="view.latestCorrection.reason">{{ view.latestCorrection.reason }}</small>
          </div>
        </section>
        <section v-if="view.observations?.length || managedRun" aria-label="实际可观察的进度">
          <h3><Icon name="check" :size="17" />实际进度</h3>
          <p v-if="codexStatus[managedRun?.status]" class="managed-observation">
            <span class="badge" :class="`badge-${codexStatus[managedRun.status][1]}`">Codex · {{ codexStatus[managedRun.status][0] }}</span>
            <small v-if="managedRun.status === 'running' && codexPhase[managedRun.phase]">{{ codexPhase[managedRun.phase] }}</small>
          </p>
          <ul v-if="view.observations?.length" class="workflow-events">
            <li v-for="item in view.observations.slice(0, 2)" :key="`${item.kind}-${item.refId}`">
              <span>{{ item.label }}</span>
              <small>{{ sourceLabel(item.source) }}<template v-if="item.at"> · {{ formatTime(item.at) }}</template></small>
            </li>
          </ul>
          <details v-if="view.observations?.length > 2" class="workflow-details">
            <summary>更早的进度（{{ view.observations.length - 2 }}）</summary>
            <ul class="workflow-events">
              <li v-for="item in view.observations.slice(2)" :key="`${item.kind}-${item.refId}`">
                <span>{{ item.label }}</span>
                <small>{{ sourceLabel(item.source) }}<template v-if="item.at"> · {{ formatTime(item.at) }}</template></small>
              </li>
            </ul>
          </details>
        </section>
      </div>
      </component>
      <details v-if="history.length" class="workflow-history">
        <summary><Icon name="history" :size="16" />查看历史方向（{{ history.length }} 条）</summary>
        <ol class="workflow-events">
          <li v-for="entry in history" :key="entry.id">
            <strong>{{ entry.kind === 'correction' ? '你的方向调整' : 'AI 工作说明' }} · 修订 {{ entry.revision }}</strong>
            <p>{{ entry.direction || entry.approach }}</p>
            <p v-if="entry.reason" class="muted">{{ entry.reason }}</p>
            <p v-if="entry.nextAction" class="muted">当时计划的下一步 · {{ entry.nextAction }}</p>
            <p v-if="entry.decision" class="muted">AI 提问 · {{ entry.decision.question }}</p>
            <p v-if="entry.answer" class="muted">你已答复 · {{ entry.answer.text }}</p>
            <small v-if="entry.createdAt">{{ formatTime(entry.createdAt) }}</small>
          </li>
        </ol>
      </details>
  </section>
</template>

<style scoped>
.workflow { overflow-wrap: anywhere; }
.workflow-focus { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 16px; background: #f8f7ff; border-bottom: 1px solid var(--line); border-radius: inherit; }
.workflow-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
.workflow-heading h2 { font-size: 19px; }
.workflow-focus > div:first-child { flex: 1 1 240px; min-width: 0; }
.workflow-next { margin-top: 5px; color: var(--text); font-size: 13px; }
.task-journey.workflow-steps { margin: 0; padding: 11px 16px; }
.workflow-steps + .workflow-columns, .workflow-steps + div > .workflow-columns { border-top: 1px solid var(--line); }
.workflow-checks { padding: 3px 16px; border-bottom: 1px solid var(--line); }
.workflow-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.workflow-columns.workflow-single-column { grid-template-columns: minmax(0, 1fr); }
.workflow-columns section { padding: 13px 16px; }
.workflow-columns section + section { border-left: 1px solid var(--line); }
.workflow-columns h3, .workflow-history summary { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.workflow-columns h3 { margin-bottom: 7px; }
.workflow-columns p, .workflow-events p { font-size: 13px; line-height: 1.55; white-space: pre-wrap; }
.workflow-follow, .workflow-details { margin-top: 7px; }
.managed-observation { display: flex; align-items: center; gap: 5px 7px; flex-wrap: wrap; margin-bottom: 7px; }
.workflow-correction { margin-top: 9px; padding: 7px 9px; border-left: 2px solid var(--primary); background: #f8f7ff; }
.workflow-correction strong, .workflow-details { font-size: 12px; }
.workflow-details ul:not(.workflow-events) { padding-left: 19px; }
.workflow-events { margin: 0; padding: 0; list-style: none; font-size: 13px; }
.workflow-events li { padding: 4px 0; }
.workflow-events li + li { border-top: 1px solid var(--line); }
.workflow-events small { display: block; margin-top: 2px; }
.workflow-history { padding: 10px 16px; border-top: 1px solid var(--line); }
.workflow-history summary { width: fit-content; }
.workflow-history .workflow-events { margin-top: 5px; }
@media (max-width: 650px) {
  .workflow-columns { grid-template-columns: minmax(0, 1fr); }
  .workflow-columns section + section { border-left: 0; border-top: 1px solid var(--line); }
}
</style>
