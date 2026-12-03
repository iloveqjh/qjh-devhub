<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import { codexPhase, codexStatus } from './codex-view'

const props = defineProps({
  task: { type: Object, required: true },
  runs: { type: Array, required: true },
  enabled: Boolean,
  canStart: Boolean,
  blocked: Boolean,
  resumeBlocked: Boolean,
  busy: Boolean,
  uncertain: Boolean,
  blockingTask: Object,
  nextTask: Object,
  followThroughTask: Object,
  formatTime: { type: Function, required: true },
})
defineEmits(['start', 'cancel', 'resume', 'release', 'evidence'])

const resumable = new Set(['interrupted', 'failed', 'cancelled'])
const active = new Set(['queued', 'running'])
const sorted = computed(() => props.runs.slice().reverse())
const current = computed(() => {
  const run = sorted.value.find(item => item.revision === props.task.revision)
  return run?.replaceable === true ? null : run
})
const history = computed(() => sorted.value.filter(run => run.id !== current.value?.id))
const uncertainHistory = computed(() => history.value.find(run => run.status === 'stale' && run.uncertain))
const followThroughLabels = {
  awaiting_acceptance: '等当前任务人工验收', queued: '已安排后续任务', existing: '沿用已安排的后续任务', blocked: '未自动启动',
}

function testSummary(tests) {
  if (Number.isInteger(tests)) return `${tests} 项测试通过`
  if (Number.isInteger(tests?.passed)) return `${tests.passed} 项测试通过`
  if (tests?.passed === true) return '指定的测试运行成功'
  return ''
}

function exitSummary(exit) {
  if (exit?.method === 'supervisor_stop') return '回传后由 QJH DevHub 停止进程'
  if (exit?.naturalExit === true) return 'Codex 正常退出'
  return ''
}
</script>

<template>
  <section id="managed-codex" class="panel managed-codex" aria-labelledby="managed-codex-heading" tabindex="-1">
    <header class="panel-header"><h2 id="managed-codex-heading"><Icon name="run" :size="18" />Codex 执行</h2></header>
    <div v-if="current" :id="`managed-run-${current.id}`" class="detail-record" tabindex="-1">
      <div class="record-title"><h3>任务修订 {{ current.revision }}<template v-if="current.attempt > 1"> · 第 {{ current.attempt }} 次尝试</template></h3>
        <span class="badge" :class="`badge-${codexStatus[current.status]?.[1] || 'neutral'}`">{{ codexStatus[current.status]?.[0] || current.status }}</span>
      </div>
      <p v-if="current.status === 'running' && codexPhase[current.phase]" class="gutter-top">{{ codexPhase[current.phase] }}</p>
      <small v-if="current.updatedAt || current.createdAt">{{ formatTime(current.updatedAt || current.createdAt) }}</small>
      <p v-if="current.reason" class="managed-reason">{{ current.reason }}</p>
      <template v-if="current.verification">
        <dl class="managed-facts">
          <div v-if="current.verification.commit"><dt>已复核的提交</dt><dd><code :title="current.verification.commit">{{ current.verification.commit.slice(0, 12) }}</code></dd></div>
          <div v-if="testSummary(current.verification.tests)"><dt>QJH DevHub 复跑测试</dt><dd>{{ testSummary(current.verification.tests) }}</dd></div>
          <div v-if="exitSummary(current.verification.exit)"><dt>运行结束方式</dt><dd>{{ exitSummary(current.verification.exit) }}</dd></div>
        </dl>
        <p v-if="current.verification.reconciled" class="muted">{{ current.verification.exit ? '已从上次的提交继续复核。' : '已复用上次的提交与回执。' }}</p>
        <details v-if="current.verification.changedFiles?.length" class="managed-files">
          <summary>变更文件（{{ current.verification.changedFiles.length }}）</summary>
          <ul><li v-for="file in current.verification.changedFiles" :key="file"><code>{{ file }}</code></li></ul>
        </details>
      </template>
      <div class="button-row gutter-top">
        <button v-if="active.has(current.status)" type="button" class="button secondary button-small" :disabled="busy" @click="$emit('cancel', current)">停止本次运行</button>
        <button v-if="resumable.has(current.status) && !resumeBlocked" type="button" class="button primary button-small" :disabled="busy || !enabled || blocked" @click="$emit('resume', current)">复核并恢复</button>
        <button v-if="current.status === 'stale' && current.uncertain" type="button" class="button secondary button-small" :disabled="busy || !enabled" @click="$emit('release', current)">核对旧运行</button>
        <button v-if="current.candidateId || current.deliveryId" type="button" class="button secondary button-small" @click="$emit('evidence', current)">查看交付和证据</button>
      </div>
      <div v-if="current.followThrough && followThroughTask" class="managed-follow">
        <strong>自动后续任务</strong> <a class="text-button" :href="`#projects/task/${followThroughTask.id}`">{{ followThroughTask.title }}</a>
        <p>{{ followThroughLabels[current.followThrough.status] || '已记录续接授权' }}<template v-if="current.followThrough.reason"> · {{ current.followThrough.reason }}</template></p>
      </div>
    </div>
    <div v-else class="detail-record">
      <p v-if="!enabled" class="muted">本机 Codex 未启用，可使用手工交接。</p>
      <p v-else-if="blocked" class="muted">请先处理任务的前置条件或范围变更。</p>
      <p v-else-if="uncertain" class="muted">先核对旧 Codex 运行是否停止。<a v-if="blockingTask" class="text-button" :href="`#projects/task/${blockingTask.id}`">查看「{{ blockingTask.title }}」</a></p>
      <p v-else-if="task.status === 'inbox'" class="muted">请先确认任务。</p>
      <p v-else-if="!canStart" class="muted">本版尚无运行记录。</p>
      <button v-if="canStart" type="button" class="button primary button-small gutter-top" :disabled="busy" @click="$emit('start')"><Icon name="run" :size="15" />启动 Codex</button>
    </div>
    <div v-if="nextTask" class="detail-record managed-next">
      <strong>下一项可推进的任务</strong>
      <a class="text-button" :href="`#projects/task/${nextTask.id}`">{{ nextTask.title }} <Icon name="arrow" :size="15" /></a>
    </div>
    <details v-if="history.length" class="detail-record managed-history" :open="Boolean(uncertainHistory)">
      <summary>历史运行（{{ history.length }}）</summary>
      <div v-for="run in history" :id="`managed-run-${run.id}`" :key="run.id" class="subline" tabindex="-1"><strong>修订 {{ run.revision }}</strong><span>{{ run.replaceable === true ? '旧安排失效' : codexStatus[run.status]?.[0] || run.status }}<small v-if="run.reason">{{ run.reason }}</small></span>
        <button v-if="run.status === 'stale' && run.uncertain" type="button" class="text-button" :disabled="busy || !enabled" @click="$emit('release', run)">核对旧运行</button><time v-else>{{ formatTime(run.updatedAt || run.createdAt) }}</time>
      </div>
    </details>
  </section>
</template>

<style scoped>
.managed-codex .detail-record { overflow-wrap: anywhere; }
.managed-reason { margin: 5px 0; color: var(--muted); }
.managed-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin: 7px 0; }
.managed-facts dt { color: var(--muted); font-size: 12px; }
.managed-facts dd { margin: 2px 0 0; }
.managed-files, .managed-history { font-size: 12px; }
.managed-files ul { padding-left: 16px; }
.managed-next { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 13px; }
.managed-follow { margin-top: 9px; border-top: 1px solid var(--line); padding-top: 7px; font-size: 12px; }
.managed-follow p { margin: 3px 0 0; color: var(--muted); }
</style>
