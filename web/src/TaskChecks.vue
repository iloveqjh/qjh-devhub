<script setup>
import { computed } from 'vue'

const props = defineProps({
  checks: { type: Array, required: true },
  sourceLabels: { type: Object, required: true },
  actionLabel: { type: Function, required: true },
  showResult: Boolean,
  busy: Boolean,
})
defineEmits(['act'])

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
  <section class="task-checks" aria-label="本次检查">
    <ul>
      <li v-for="{ check, status, action } in rows" :key="check.criterion">
        <span class="badge" :class="`badge-${status[1]}`">{{ status[0] }}</span>
        <div>
          <strong>{{ check.criterion }}</strong>
          <p v-if="check.reason && (showResult || check.status !== 'passed')">{{ check.reason }}</p>
          <details v-if="check.source || check.environment || (check.reason && check.status === 'passed' && !showResult)">
            <summary>检查依据</summary>
            <p v-if="check.status === 'passed' && check.reason && !showResult">{{ check.reason }}</p>
            <small v-if="check.source || check.environment">
              <template v-if="check.source">{{ sourceLabels[check.source] || check.source }}</template><template v-if="check.source && check.environment"> · </template>{{ check.environment }}
            </small>
          </details>
        </div>
        <button v-if="action" class="text-button" type="button" :disabled="busy" @click="$emit('act', check)">{{ action }}</button>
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
@media (max-width: 540px) { .task-checks li { grid-template-columns: auto minmax(0, 1fr); } .task-checks li button { grid-column: 2; } }
</style>
