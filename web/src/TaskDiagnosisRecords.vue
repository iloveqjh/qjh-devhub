<script setup>
import { computed } from 'vue'
import { diagnosisOutcomeLabels } from './handoff-view'

const props = defineProps({
  record: { type: Object, required: true },
  formatTime: { type: Function, required: true },
  evidence: { type: Array, required: true },
  historical: Boolean,
})
defineEmits(['jump'])

const evidenceNames = { read: '读取本轮说明', delivery: '交付回执', check: '检查记录' }
const sourceNames = {
  devhub: 'QJH DevHub', agent: 'AI 回传', owner: '负责人登记', owner_observation: '人工观察',
  local_check: '合成内置检查', local_codex_verifier: 'QJH DevHub 受管测试', intake_independent_reviewer: '独立 Codex 复查',
}
const evidenceStatus = { review_pending: '待核对', passed: '通过', failed: '未通过', pass: '通过', fail: '未通过',
  skipped: '已跳过', error: '执行出错', stale: '已失效', not_run: '未运行' }
const relevanceNames = { current: '当前验收检查', historical: '历史检查', supplemental: '补充观察' }
const decisionStatus = { waiting: '待答复', answered: '已答复', closed: '已结束' }
const evidenceKey = entry => `${entry.kind}-${entry.id}`
const evidenceByKey = computed(() => new Map(props.evidence.map(entry => [evidenceKey(entry), entry])))

function evidenceReference(reference) {
  const entry = evidenceByKey.value.get(evidenceKey(reference))
  const name = entry?.criterion || evidenceNames[reference.kind]
  return [name, entry?.version, entry?.createdAt && props.formatTime(entry.createdAt)].filter(Boolean).join(' · ')
}

function relevanceLabel(entry) {
  if (entry.supplement) return '补充观察'
  if (props.historical) return ''
  return relevanceNames[entry.relevance]
}
</script>

<template>
  <div class="diagnosis-records">
    <ul v-if="evidence.length" aria-label="已登记的排查证据">
      <li v-for="entry in evidence" :key="evidenceKey(entry)">
        <strong>{{ entry.criterion || evidenceNames[entry.kind] }}</strong>
        <small>
          <template v-if="entry.version">{{ entry.version }} · </template>
          {{ sourceNames[entry.source] || '来源待核对' }}
          <template v-if="entry.environment"> · {{ entry.environment }}</template>
          <template v-if="entry.kind === 'check' && relevanceLabel(entry)"> · {{ relevanceLabel(entry) }}</template>
          <template v-if="evidenceStatus[entry.status]"> · {{ evidenceStatus[entry.status] }}</template>
          <template v-if="entry.createdAt"> · <time :datetime="entry.createdAt">{{ formatTime(entry.createdAt) }}</time></template>
          <template v-if="entry.createdAt < record.round.openedAt"> · 此轮开启前登记</template>
          <template v-if="entry.attachmentCount"> · 已登记 {{ entry.attachmentCount }} 个附件</template>
        </small>
        <a v-if="entry.target" class="text-button" :href="`#projects/task/${record.round.taskId}/${entry.target}`" @click.left.exact.prevent="$emit('jump', entry.target)">{{ entry.linkLabel || (entry.kind === 'delivery' ? '查看交付回执' : '查看检查记录') }}</a>
      </li>
    </ul>
    <ul v-if="record.reports.length" aria-label="AI 排查回报">
      <li v-for="report in record.reports" :key="report.id">
        <strong>AI 回报 · {{ diagnosisOutcomeLabels[report.diagnosis.outcome] }}</strong><time :datetime="report.createdAt">{{ formatTime(report.createdAt) }}</time>
        <p>{{ report.approach }}</p>
        <p v-if="report.reason"><strong>依据</strong> {{ report.reason }}</p>
        <p v-if="report.nextAction"><strong>当时的下一步</strong> {{ report.nextAction }}</p>
        <p v-if="report.assumptions?.length"><strong>待核对</strong> {{ report.assumptions.join('、') }}</p>
        <p v-if="report.diagnosis.evidence.length" class="muted"><strong>引用记录</strong> {{ report.diagnosis.evidence.map(evidenceReference).join('、') }}</p>
      </li>
    </ul>
    <ul v-if="record.decisions.length" aria-label="排查中的负责人决定">
      <li v-for="decision in record.decisions" :key="decision.id">
        <strong>{{ decision.question }}</strong>
        <small>{{ decisionStatus[decision.status] }}</small>
        <p v-if="decision.answer">{{ decision.answer.text }}</p>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.diagnosis-records { display: grid; gap: 8px; }
ul { list-style: none; margin: 0; padding: 0; }
li { padding: 8px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
li:last-child { border-bottom: 0; }
li > time { margin-inline-start: 8px; font-size: 12px; }
li > small { display: block; margin-top: 4px; }
p { font-size: 13px; line-height: 1.55; margin-top: 5px; white-space: pre-wrap; }
.text-button { min-height: 34px; font-size: 13px; }
</style>
