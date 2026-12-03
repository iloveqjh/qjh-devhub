<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import Icon from './Icon.vue'
import TaskDiagnosisRecords from './TaskDiagnosisRecords.vue'
import { diagnosisOutcomeLabels } from './handoff-view'

const props = defineProps({
  diagnosis: Object,
  decision: Object,
  instructions: String,
  canSet: Boolean,
  canConnect: Boolean,
  busy: Boolean,
  formatTime: { type: Function, required: true },
  evidenceDetails: { type: Function, required: true },
})
defineEmits(['set', 'decide', 'connect', 'jump'])

const active = computed(() => Boolean(props.diagnosis?.active))
const latestReport = computed(() => props.diagnosis?.reports[0])
const evidenceFor = record => (record?.evidence ?? []).map(entry => ({ ...entry, ...props.evidenceDetails(entry, record.round) }))
const evidence = computed(() => evidenceFor(props.diagnosis))
const reportEvidence = computed(() => evidence.value.filter(entry =>
  latestReport.value?.diagnosis.evidence.some(reference => reference.kind === entry.kind && reference.id === entry.id)))
const reportVersions = computed(() => [...new Set(reportEvidence.value.map(entry => entry.version).filter(Boolean))])
const reportAboutPreviousVersion = computed(() => reportEvidence.value.some(entry => entry.relevance === 'historical') &&
  !reportEvidence.value.some(entry => entry.relevance === 'current' || entry.relevance === 'supplemental'))
const reportDecisionAnswered = computed(() => props.diagnosis?.decisions.some(item => item.id === latestReport.value?.id && item.status === 'answered'))
const read = computed(() => evidence.value.some(entry => entry.kind === 'read'))
const delivery = computed(() => evidence.value.find(entry => entry.kind === 'delivery'))
const deliveryStatus = computed(() => {
  if (!delivery.value) return ''
  if (delivery.value.createdAt < props.diagnosis.round.openedAt) return '已有交付回执'
  return delivery.value.source === 'agent' ? '已收到 AI 交付回执' : '已登记交付回执'
})
const historical = computed(() => (props.diagnosis?.history ?? []).map(item => ({ ...item, evidence: evidenceFor(item) })))
const status = computed(() => {
  if (!active.value) return historical.value.length ? '已关闭' : ''
  if (latestReport.value) return '已收到 AI 排查回报'
  if (read.value) return 'AI 已读取，等待排查回报'
  return '等待 AI 读取本轮说明'
})
const open = ref(active.value)
const showInstructions = ref(false)
const instructionsField = ref(null)
const copyFeedback = ref('')

watch(active, value => { if (value) open.value = true })
watch(() => props.instructions, () => {
  showInstructions.value = false
  copyFeedback.value = ''
})

async function copyInstructions() {
  const current = props.instructions
  try {
    await navigator.clipboard.writeText(current)
    if (current === props.instructions) copyFeedback.value = '排查指令已复制。'
  } catch {
    if (current !== props.instructions) return
    showInstructions.value = true
    copyFeedback.value = '浏览器无法自动复制，已选中排查指令。'
    await nextTick()
    instructionsField.value?.focus()
    instructionsField.value?.select()
  }
}
</script>

<template>
  <details id="task-diagnosis" tabindex="-1" class="progressive-panel diagnosis-panel space-top" :open="open" @toggle.self="open = $event.target.open">
    <summary><Icon name="activity" :size="17" /><strong>深度排查</strong><span v-if="status" class="diagnosis-status" role="status">{{ status }}</span></summary>
    <div class="diagnosis-body">
      <template v-if="active">
        <div class="diagnosis-grid">
          <section>
            <h3>已确认</h3>
            <template v-if="latestReport">
              <small>{{ reportAboutPreviousVersion ? '较早版本的 AI 回报' : 'AI 排查回报' }} · {{ diagnosisOutcomeLabels[latestReport.diagnosis.outcome] }} · <time :datetime="latestReport.createdAt">{{ formatTime(latestReport.createdAt) }}</time></small>
              <p v-if="reportVersions.length" class="muted">回报引用 {{ reportVersions.join('、') }}</p>
              <p>{{ latestReport.reason }}</p>
            </template>
            <p v-else>{{ read ? 'QJH DevHub 已记录 AI 读取本轮说明。' : '本轮排查已开启。' }}</p>
            <p v-if="delivery" class="diagnosis-delivery">
              {{ deliveryStatus }}<span v-if="delivery.version" class="muted">{{ delivery.version }}</span>
              <small v-if="delivery.relevance === 'current'">本次验收</small>
              <small v-else-if="delivery.relevance === 'historical'">本次验收使用其他交付</small>
              <a v-if="delivery.target" class="text-button" :href="`#projects/task/${diagnosis.round.taskId}/${delivery.target}`" @click.left.exact.prevent="$emit('jump', delivery.target)">查看交付</a>
            </p>
          </section>
          <section>
            <h3>下一步</h3>
            <p v-if="decision">答复 AI 的问题。</p>
            <p v-else-if="reportDecisionAnswered">已答复，等待 AI 更新排查回报。</p>
            <p v-else-if="reportAboutPreviousVersion">等待 AI 核对当前版本并更新排查回报。</p>
            <template v-else-if="latestReport">
              <small>AI 计划</small><p>{{ latestReport.nextAction }}</p>
            </template>
            <p v-else>{{ read ? '等待 AI 回传排查结果。' : '把本轮指令发给已获交接授权的 AI。' }}</p>
          </section>
        </div>
        <section v-if="decision" class="diagnosis-decision">
          <h3>需要你决定</h3>
          <p>{{ decision.question }}</p>
          <button type="button" class="button secondary button-small" :disabled="busy" @click="$emit('decide', decision)">回答 AI 的问题</button>
        </section>
        <div v-if="instructions || canSet" class="button-row diagnosis-actions">
          <button v-if="instructions" type="button" class="button secondary button-small" :disabled="busy" @click="copyInstructions"><Icon name="file" :size="15" />复制排查指令</button>
          <button v-if="instructions && canConnect" type="button" class="text-button" :disabled="busy" @click="$emit('connect')">连接本机 AI</button>
          <button v-if="canSet" type="button" class="text-button diagnosis-close" :disabled="busy" @click="$emit('set', false)">关闭深度排查</button>
        </div>
        <p class="diagnosis-feedback muted" role="status">{{ copyFeedback }}</p>
        <div v-if="showInstructions" class="diagnosis-preview">
          <textarea ref="instructionsField" :value="instructions" aria-label="可复制的排查指令" readonly rows="5"></textarea>
        </div>
        <details v-if="evidence.length || diagnosis.reports.length || diagnosis.decisions.length" class="diagnosis-fold">
          <summary>排查证据与回报</summary>
          <TaskDiagnosisRecords :record="diagnosis" :evidence="evidence" :format-time="formatTime" @jump="$emit('jump', $event)" />
        </details>
      </template>
      <div v-else-if="canSet" class="diagnosis-intro">
        <p>为当前交接收集排查回报、证据和待决定事项。</p>
        <button type="button" class="button secondary button-small" :disabled="busy" @click="$emit('set', true)">开启深度排查</button>
      </div>
      <details v-if="historical.length" class="diagnosis-fold">
        <summary>历史轮次（{{ historical.length }}）</summary>
        <details v-for="item in historical" :key="item.round.id" class="diagnosis-history-row">
          <summary>修订 {{ item.round.revision }} · 开启于 {{ formatTime(item.round.openedAt) }}<template v-if="item.round.closedAt"> · 结束于 {{ formatTime(item.round.closedAt) }}</template></summary>
          <TaskDiagnosisRecords v-if="item.reports.length || item.evidence.length || item.decisions.length" :record="item" :evidence="item.evidence" :format-time="formatTime" historical @jump="$emit('jump', $event)" />
          <p v-else class="muted">此轮无回报或证据。</p>
        </details>
      </details>
    </div>
  </details>
</template>

<style scoped>
.diagnosis-panel > summary { flex-wrap: wrap; row-gap: 5px; }
.diagnosis-status { color: var(--muted); font-size: 12px; }
.diagnosis-body { padding: 0 15px 14px; overflow-wrap: anywhere; }
.diagnosis-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 15px; padding: 13px 0; border-block: 1px solid var(--line); }
.diagnosis-body h3 { font-size: 14px; margin-bottom: 4px; }
.diagnosis-body p { font-size: 13px; line-height: 1.55; white-space: pre-wrap; }
.diagnosis-body small + p { margin-top: 4px; }
.diagnosis-delivery { display: flex; align-items: center; flex-wrap: wrap; gap: 0 8px; margin-top: 4px; }
.diagnosis-decision { padding: 10px 12px; margin-top: 12px; background: #fff7e6; border-radius: 8px; }
.diagnosis-decision .button { margin-top: 7px; }
.diagnosis-intro { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-top: 2px; }
.diagnosis-actions { margin-top: 10px; }
.diagnosis-actions .text-button, .diagnosis-delivery .text-button { min-height: 32px; font-size: 12px; }
.diagnosis-actions .diagnosis-close { margin-left: auto; color: var(--muted); }
.diagnosis-feedback:empty { position: absolute; }
.diagnosis-feedback:not(:empty) { margin-top: 6px; }
.diagnosis-preview textarea { width: 100%; resize: vertical; margin-top: 7px; padding: 7px; border: 1px solid var(--line); border-radius: 6px; line-height: 1.4; }
.diagnosis-fold { border-top: 1px solid var(--line); margin-top: 11px; padding-top: 8px; }
.diagnosis-fold summary { font-size: 13px; }
.diagnosis-history-row { padding: 6px 0 4px 12px; }
.diagnosis-history-row p { margin-top: 6px; }
@media (max-width: 560px) {
  .diagnosis-grid { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .diagnosis-actions .diagnosis-close { margin-left: 0; }
}
</style>
