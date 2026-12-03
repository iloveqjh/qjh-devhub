<script setup>
import { computed } from 'vue'

const props = defineProps({
  checks: { type: Array, required: true },
  sourceLabels: { type: Object, required: true },
  environmentLabels: { type: Object, default: () => ({}) },
  actionLabel: { type: Function, required: true },
  showResult: Boolean,
  compactEvidence: Boolean,
  historical: Boolean,
  returnFailed: Boolean,
  busy: Boolean,
})
defineEmits(['act', 'return-failed'])

const statuses = {
  passed: ['通过', 'green'],
  failed: ['失败', 'red'],
  not_run: ['未运行', 'amber'],
  skipped: ['已跳过', 'amber'],
  stale: ['已过期', 'neutral'],
}

const rows = computed(() => props.checks.map(check => ({
  check, status: statuses[check.status] || ['待核对', 'neutral'], action: props.actionLabel(check),
})))
</script>

<template>
  <section class="task-checks" :aria-label="historical ? '历史检查' : '本次检查'">
    <ul>
      <li v-for="{ check, status, action } in rows" :key="check.criterion">
        <span class="badge" :class="`badge-${status[1]}`">{{ status[0] }}</span>
        <div>
          <strong>{{ check.criterion }}</strong>
          <p v-if="check.reason && !compactEvidence && (showResult || check.status !== 'passed')">{{ check.reason }}</p>
          <small v-if="check.environment">{{ ['passed', 'failed'].includes(check.status) ? '检查环境' : '要求环境' }} · {{ environmentLabels[check.environment] || check.environment }}</small>
          <details v-if="check.source || (check.reason && (compactEvidence || (check.status === 'passed' && !showResult)))">
            <summary>检查依据</summary>
            <p v-if="check.reason && (compactEvidence || (check.status === 'passed' && !showResult))">{{ check.reason }}</p>
            <small v-if="check.source">{{ sourceLabels[check.source] || check.source }}</small>
          </details>
        </div>
        <div v-if="action || (returnFailed && check.status === 'failed' && check.source === 'owner_observation')" class="check-actions">
          <button v-if="action" class="text-button" type="button" :disabled="busy" @click="$emit('act', check)">{{ action }}</button>
          <button v-if="returnFailed && check.status === 'failed' && check.source === 'owner_observation'" class="text-button" type="button" :disabled="busy" @click="$emit('return-failed', check)">按这项退回</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.task-checks { min-width: 0; padding: 8px 0; overflow-wrap: anywhere; }
.task-checks ul { list-style: none; margin: 4px 0 0; padding: 0; }
.task-checks li { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: 7px; padding: 7px 0; border-top: 1px solid var(--line); }
.task-checks li strong { font-size: 13px; }
.task-checks small, .task-checks p { display: block; margin-top: 2px; font-size: 12px; line-height: 1.5; color: var(--muted); }
.task-checks details { margin-top: 3px; font-size: 12px; }
.task-checks button { text-align: start; font-size: 12px; }
.check-actions { display: flex; flex-wrap: wrap; gap: 7px; }
@media (max-width: 540px) { .task-checks li { grid-template-columns: auto minmax(0, 1fr); } .check-actions { grid-column: 2; } }
</style>
