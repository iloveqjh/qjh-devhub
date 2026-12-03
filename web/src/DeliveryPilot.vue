<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({ request: { type: Function, required: true } })
const emit = defineEmits(['updated', 'auth-expired'])
const states = {
  draft: ['需求待确认', 'neutral'], working: ['执行中', 'blue'], reviewing: ['独立复查中', 'blue'],
  retrying: ['自动退修中', 'amber'], uncertain: ['待核对', 'amber'], paused: ['已暂停', 'amber'],
  awaiting_acceptance: ['待你接受', 'green'], accepted: ['已接受', 'green'], returned: ['已退回', 'amber'],
}
const reviewStates = { pass: '复查通过', fail: '复查失败', not_run: '复查未完成' }
const roles = { executor: '执行会话', reviewer: '独立复查会话', controller: '项目主控' }
const dispatchStates = { queued: '排队', prepared: '排队', sending: '正在发送', sent: '已送达',
  unknown: '待核对', rejected: '未受理', received: '收到回执', consumed: '已入库',
  cancelled: '已取消', superseded: '已替换', interrupted: '已中断' }
const recoveryStates = {
  active: '找到原回合，原执行者仍在运行', waiting: '等待原回执', uncertain: '原回合待核对',
  not_sent: '原派工未送达', receipt_matched: '找到原执行回执',
  exit_confirmed: '已确认原执行者退出', attempt_reopened: '已封存半成品并开新尝试',
}
const view = ref(null)
const raw = ref('')
const revision = ref('')
const revising = ref(null)
const field = ref(null)
const busy = ref(false)
const loadError = ref('')
const submitError = ref('')
const notice = ref('')
const text = computed({
  get: () => revising.value ? revision.value : raw.value,
  set: value => { if (revising.value) revision.value = value; else raw.value = value },
})
const groups = computed(() => {
  const items = view.value?.items ?? []
  return [
    { title: '需要你决定', items: items.filter(item => item.state === 'awaiting_acceptance') },
    { title: '交付记录', items: items.filter(item => item.state !== 'awaiting_acceptance') },
  ].filter(group => group.items.length)
})
const taskLink = (item, candidateId) => '#projects/task/' + item.taskId + (candidateId ? '/candidate-' + candidateId : '')
let generation = 0
let polling = false
let timer
let mounted = true

function showError(problem, target) {
  if (problem.status === 401) emit('auth-expired')
  else target.value = problem.message
}
async function refresh() {
  if (polling) return
  const request = ++generation
  polling = true
  try {
    const snapshot = await props.request('/api/intake')
    if (request === generation) {
      view.value = snapshot
      loadError.value = ''
    }
  } catch (problem) {
    if (request === generation) showError(problem, loadError)
  } finally {
    polling = false
  }
}
async function revise(item) {
  revising.value = item
  revision.value = ''
  submitError.value = ''
  await nextTick()
  field.value?.focus()
}
async function send() {
  if (!text.value.trim() || busy.value || !view.value?.enabled || view.value.readOnly) return
  busy.value = true
  submitError.value = ''
  notice.value = ''
  ++generation
  const item = revising.value
  try {
    if (item) await props.request('/api/actions/intake.revise', { id: item.id, raw: text.value })
    else await props.request('/api/actions/intake.submit', { raw: text.value,
      ...(view.value.projectId && { projectId: view.value.projectId }) })
    if (!mounted) return
    text.value = ''
    revising.value = null
    notice.value = item ? '已记录补充要求。' : '已保存需求。'
    emit('updated')
  } catch (problem) {
    if (mounted) showError(problem, submitError)
    return
  } finally {
    busy.value = false
  }
  await refresh()
}

onMounted(() => {
  refresh()
  timer = setInterval(() => {
    if (!busy.value && document.visibilityState === 'visible') refresh()
  }, 2000)
})
onUnmounted(() => {
  mounted = false
  ++generation
  clearInterval(timer)
})
</script>

<template>
  <div class="pilot-page">
    <header class="page-heading"><h1>交付对话</h1></header>
    <div v-if="loadError" role="alert" class="error-banner dismissible">
      <span>{{ loadError }}</span><button type="button" class="text-button" @click="refresh">重新加载</button>
    </div>
    <p v-if="!view && !loadError" role="status">加载交付记录…</p>
    <p v-else-if="view && !view.enabled">当前实例未启用交付试点。</p>
    <template v-if="view?.enabled">
      <p v-if="view.readOnly" role="status">查看模式</p>
      <form v-else class="panel pilot-form" @submit.prevent="send">
        <p v-if="view.projectName">隔离项目 · {{ view.projectName }}</p>
        <label class="field">
          <span>{{ revising ? '补充要求' : '告诉项目主控需要做什么' }}</span>
          <textarea ref="field" v-model="text" :disabled="busy" maxlength="1000" rows="3" required />
        </label>
        <p v-if="revising">{{ revising.goal || revising.raw }}</p>
        <p v-if="submitError" class="error-banner" role="alert">{{ submitError }}</p>
        <div class="button-row">
          <button type="submit" class="button primary" :disabled="busy || !text.trim()">{{ revising ? '提交补充' : '交给项目主控' }}</button>
          <button v-if="revising" type="button" class="text-button" :disabled="busy" @click="revising = null">取消补充</button>
          <span v-if="notice" role="status">{{ notice }}</span>
        </div>
      </form>

      <section v-for="group in groups" :key="group.title" :aria-label="group.title" class="pilot-group">
        <h2>{{ group.title }}</h2>
        <article v-for="item in group.items" :key="item.id" class="panel pilot-card">
          <div class="record-title">
            <h3>{{ item.goal || item.raw }}</h3>
            <span class="badge" :class="'badge-' + (states[item.state]?.[1] ?? 'neutral')">{{ states[item.state]?.[0] ?? '待核对' }}</span>
          </div>
          <p v-if="item.state === 'uncertain'" class="pilot-blocker" role="status">{{ item.reason || '还没有可核对的原回执。' }}</p>
          <p v-else-if="item.reason">{{ item.reason }}</p>
          <div class="button-row">
            <a v-if="item.taskId" :href="taskLink(item)" class="button secondary button-small">
              {{ item.state === 'awaiting_acceptance' ? (view.readOnly ? '查看验收证据' : '查看证据并决定') : '打开任务' }}<Icon name="arrow" :size="15" />
            </a>
            <button v-if="!view.readOnly && item.state !== 'accepted'" type="button" class="text-button" :disabled="busy" @click="revise(item)">补充要求</button>
            <span v-if="item.retryCount">已自动退修 {{ item.retryCount }} 次</span>
          </div>
          <details class="pilot-detail">
            <summary>原话与执行记录</summary>
            <p class="pilot-raw">{{ item.raw }}</p>
            <p v-if="item.requirementVersion">需求版本 {{ item.requirementVersion }}</p>
            <ol v-if="item.attempts?.length">
              <li v-for="attempt in item.attempts" :key="attempt.id">
                <span>执行修订 {{ attempt.revision }} · {{ attempt.interrupted ? '中断，未生成候选' : reviewStates[attempt.review] || '等待复查' }}</span>
                <a v-if="attempt.candidateId" class="text-button" :href="taskLink(item, attempt.candidateId)">查看该轮证据</a>
                <details v-if="attempt.dispatches?.length" class="pilot-dispatches">
                  <summary>派工和回执</summary>
                  <ul>
                    <li v-for="dispatch in attempt.dispatches" :key="dispatch.id">
                      <span>{{ roles[dispatch.role] || dispatch.role }} · {{ dispatchStates[dispatch.status] || dispatch.status }}</span>
                      <small>派工 {{ dispatch.id }}<template v-if="dispatch.turnId"> · 回合 {{ dispatch.turnId }}</template></small>
                    </li>
                  </ul>
                </details>
              </li>
            </ol>
          </details>
          <details v-if="item.recoveries?.length" class="pilot-detail">
            <summary>恢复记录</summary>
            <ol>
              <li v-for="event in item.recoveries" :key="event.dispatchId + ':' + event.status + ':' + event.at">
                <span>{{ recoveryStates[event.status] || event.status }}</span>
                <small v-if="event.reason">{{ event.reason }}</small>
                <small>原修订 {{ event.revision }} · 派工 {{ event.dispatchId }}<template v-if="event.turnId"> · 回合 {{ event.turnId }}</template></small>
                <small v-if="event.replacementRevision">新修订 {{ event.replacementRevision }}<template v-if="event.archivedSha256"> · 半成品 <code :title="event.archivedSha256">{{ event.archivedSha256.slice(0, 12) }}</code></template></small>
              </li>
            </ol>
          </details>
        </article>
      </section>
    </template>
  </div>
</template>

<style scoped>
.pilot-page { max-width: 860px; }
.pilot-form, .pilot-card { display: grid; gap: 12px; padding: 16px; overflow-wrap: anywhere; }
.pilot-group { display: grid; gap: 10px; margin-top: 22px; }
.pilot-group h2 { font-size: 17px; }
.pilot-card h3 { font-size: 16px; }
.pilot-detail { border-top: 1px solid var(--line); padding-top: 9px; }
.pilot-detail summary { cursor: pointer; }
.pilot-detail p, .pilot-detail ol { margin-top: 7px; }
.pilot-detail ol { padding-left: 20px; }
.pilot-dispatches { margin-top: 4px; }
.pilot-dispatches ul { padding-left: 16px; }
.pilot-detail li + li { margin-top: 6px; }
.pilot-detail small { display: block; color: var(--muted); }
.pilot-raw { white-space: pre-wrap; }
.pilot-blocker { background: #fff3d8; color: #68440e; padding: 9px; border-radius: 7px; }
</style>
