<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'
import { projectProgress, sortProjectActions } from './workspace-view'

const props = defineProps({
  projects: { type: Array, required: true },
  projectEntries: { type: Map, required: true },
  taskEntries: { type: Map, required: true },
  busy: Boolean,
  hasSample: Boolean,
  demoMode: Boolean,
  intakeEnabled: Boolean,
  archivedCount: Number,
  formatTime: { type: Function, required: true },
})
defineEmits(['create-project', 'open-example', 'capture-request'])

const firstUse = computed(() => !props.projects.length)
const projectById = computed(() => new Map(props.projects.map(project => [project.id, project])))
const relevantTasks = computed(() => [...props.taskEntries.values()].filter(entry => projectById.value.has(entry.task.projectId)))
const actions = computed(() => {
  const byProject = new Map()
  for (const entry of relevantTasks.value) {
    if (!byProject.has(entry.task.projectId)) byProject.set(entry.task.projectId, [])
    byProject.get(entry.task.projectId).push(entry)
  }
  const ranked = [...byProject.values()].map(sortProjectActions).filter(group => group.length)
    .sort((left, right) => left[0].progress.order - right[0].progress.order)
  const queue = [...ranked.map(group => group[0]), ...ranked.flatMap(group => group.slice(1))]
  return [...queue.filter(entry => entry.view.ownerDecision), ...queue.filter(entry => !entry.view.ownerDecision)]
})
const waiting = computed(() => relevantTasks.value.filter(entry => entry.progress.group === 'waiting'))
const next = computed(() => actions.value[0])
const projectCards = computed(() => props.projects.map(project => {
  const view = props.projectEntries.get(project.id)
  const progress = projectProgress(view)
  const latest = view?.recent?.[0]
  return { project, progress, latest, at: latest?.at || project.createdAt || '' }
}).sort((left, right) => right.at.localeCompare(left.at)).slice(0, 3))
</script>

<template>
  <div class="home-overview">
    <template v-if="firstUse">
      <header class="welcome">
        <div class="welcome-copy">
          <h1>换个 AI 对话，<br class="desktop-break" />接着做同一项任务</h1>
          <p>把当前要求和完成标准一起交过去。拿到结果后，逐项核对。</p>
          <div class="button-row">
            <button type="button" class="button primary" :disabled="busy" @click="$emit('capture-request')">{{ intakeEnabled ? '提交交付需求' : '记下需求' }}</button>
            <button type="button" class="button secondary" :disabled="busy" @click="$emit('open-example')">
              {{ hasSample ? '继续账单示例' : '体验账单示例' }}<Icon name="arrow" :size="17" />
            </button>
            <button type="button" class="button secondary" :disabled="busy" @click="$emit('create-project')">{{ demoMode ? '创建练习项目' : '创建自己的项目' }}</button>
            <a v-if="archivedCount" class="text-button" href="#projects">查看已归档项目（{{ archivedCount }}）</a>
          </div>
        </div>
      </header>
      <slot name="request-queue" />
    </template>

    <template v-else>
      <header class="page-heading home-heading">
        <h1>AI 项目工作台</h1>
        <div class="button-row">
          <button type="button" class="button primary" :disabled="busy" @click="$emit('capture-request')">{{ intakeEnabled ? '提交交付需求' : '记下需求' }}</button>
          <button type="button" class="button secondary" :disabled="busy" @click="$emit('create-project')"><Icon name="plus" :size="17" />创建项目</button>
        </div>
      </header>
      <slot name="request-queue" />
      <section v-if="next" class="panel home-next" aria-labelledby="home-next-title">
        <div class="home-next-copy">
          <div class="home-next-label"><Icon name="queue" :size="17" /><h2 id="home-next-title">{{ next.view.ownerDecision ? '需要你决定' : '下一步' }}</h2></div>
          <p class="home-task-title">{{ next.task.title }}</p>
          <p class="home-task-context">{{ projectById.get(next.task.projectId).name }}<template v-if="!next.view.ownerDecision"> · {{ next.progress.label }}</template></p>
          <p v-if="next.view.ownerDecision" class="home-task-context">{{ next.view.ownerDecision.question }}</p>
        </div>
        <a class="button primary" :href="'#projects/task/' + next.task.id + (next.progress.action === '打开任务说明' ? '/handoff' : '')">{{ next.progress.action }}<Icon name="arrow" :size="17" /></a>
      </section>
      <section v-else-if="!relevantTasks.length" class="panel home-next" aria-labelledby="home-next-title">
        <div class="home-next-copy"><h2 id="home-next-title">{{ projectEntries.get(projectCards[0].project.id)?.inactiveCount ? '当前没有进行中的任务' : '添加第一项任务' }}</h2><p class="home-task-context">{{ projectCards[0].project.name }}</p></div>
        <a class="button primary" :href="'#projects/project/' + projectCards[0].project.id">打开项目<Icon name="arrow" :size="17" /></a>
      </section>
      <section v-else-if="!waiting.length" class="panel home-next" aria-labelledby="home-next-title">
        <div class="home-next-copy"><h2 id="home-next-title">当前任务均已验收</h2></div>
      </section>

      <div v-if="actions.length > 1 || waiting.length" class="home-activity">
        <section v-for="group in [{ title: '其他待办', entries: actions.slice(1) }, { title: '等待中', entries: waiting }].filter(group => group.entries.length)"
          :key="group.title" class="panel home-list">
          <header class="home-section-header"><h2>{{ group.title }}</h2><span>{{ group.entries.length }} 项</span></header>
          <ul>
            <li v-for="entry in group.entries.slice(0, 3)" :key="entry.task.id">
              <a :href="'#projects/task/' + entry.task.id">
                <span><strong>{{ entry.task.title }}</strong><small>{{ projectById.get(entry.task.projectId).name }}</small><small v-if="entry.view.ownerDecision">{{ entry.view.ownerDecision.question }}</small></span>
                <span class="badge" :class="'badge-' + entry.progress.tone">{{ entry.progress.label }}</span>
              </a>
            </li>
          </ul>
          <a v-if="group.entries.length > 3" class="text-button home-list-more" href="#projects">查看各项目任务 <Icon name="arrow" :size="15" /></a>
        </section>
      </div>

      <section class="home-projects" aria-labelledby="home-projects-title">
        <header class="home-section-header">
          <h2 id="home-projects-title">我的项目</h2>
          <a v-if="projects.length > projectCards.length" class="text-button" href="#projects">查看全部 <Icon name="arrow" :size="15" /></a>
        </header>
        <ul>
          <li v-for="card in projectCards" :key="card.project.id">
            <a class="panel home-project-link" :href="'#projects/project/' + card.project.id">
              <div class="home-project-name"><Icon name="project" :size="18" /><h3>{{ card.project.name }}</h3><Icon name="chevron" :size="16" class="row-arrow" /></div>
              <span class="home-project-count">{{ card.progress.total ? `${card.progress.done} / ${card.progress.total} ${card.progress.label}` : projectEntries.get(card.project.id)?.inactiveCount ? '当前没有进行中的任务' : '还没有任务' }}</span>
              <span v-if="card.latest" class="home-project-count">{{ card.latest.label }} · {{ formatTime(card.latest.at) }}</span>
            </a>
          </li>
        </ul>
      </section>
      <button type="button" class="text-button home-example-link" :disabled="busy" @click="$emit('open-example')"><Icon name="flask" :size="16" />{{ hasSample ? '重看账单示例' : '体验账单示例' }}</button>
    </template>
  </div>
</template>

<style scoped>
.home-overview { display: grid; gap: 22px; overflow-wrap: anywhere; }
.welcome { padding: clamp(24px, 5vw, 60px); border: 1px solid #e4dff4; border-radius: 16px; background: linear-gradient(120deg, #f1edfd, #fbfaff); }
.welcome h1 { font-size: clamp(28px, 4vw, 48px); line-height: 1.25; font-weight: 750; letter-spacing: -.035em; color: #251a47; }
.welcome-copy > p { margin: 13px 0 22px; color: #514964; font-size: 15px; line-height: 1.6; }
.welcome .button, .home-next .button { min-height: 44px; padding-inline: 14px; }
.home-list ul, .home-projects ul { list-style: none; margin: 0; padding: 0; }
.home-heading { margin-bottom: 0; }
.home-next { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 14px; padding: clamp(14px, 3vw, 25px); border-color: #dfd9f5; background: #f5f3fc; }
.home-next-copy { flex: 1 1 225px; }
.home-next h2, .home-section-header h2 { font-size: 16px; font-weight: 690; }
.home-next-label { display: flex; align-items: center; gap: 8px; color: var(--primary-dark); }
.home-task-title { margin-top: 7px; font-size: clamp(19px, 2.5vw, 25px); font-weight: 690; }
.home-task-context { margin-top: 5px; color: var(--muted); line-height: 1.5; }
.home-activity, .home-projects ul { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr)); gap: 12px; align-items: start; }
.home-section-header { display: flex; justify-content: space-between; align-items: center; gap: 10px; min-height: 39px; }
.home-section-header > span { color: var(--muted); font-size: 12px; }
.home-list .home-section-header { padding: 11px 14px; }
.home-list li { border-top: 1px solid var(--line); }
.home-list li a { display: flex; justify-content: space-between; align-items: center; gap: 9px; padding: 11px 14px; min-height: 50px; }
.home-list li a:hover { background: #f8f7fd; }
.home-list li small, .home-project-count { display: block; margin-top: 3px; color: var(--muted); font-size: 12px; }
.home-list-more { margin: 8px 14px 11px; }
.home-project-link { display: block; padding: 13px 14px; }
.home-project-link:hover { border-color: #c7bff5; }
.home-project-name { display: grid; grid-template-columns: 18px minmax(0, 1fr) 16px; align-items: center; gap: 8px; color: var(--primary); }
.home-project-name h3 { color: var(--text); font-size: 14px; }
.home-project-count { margin: 5px 0 0 26px; }
.home-example-link { justify-self: start; }
@media (max-width: 730px) {
  .desktop-break { display: none; }
}
@media (max-width: 575px) {
  .home-overview { gap: 15px; }
}
</style>
