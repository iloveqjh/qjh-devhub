<script setup>
import { computed } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  project: { type: Object, required: true },
  view: Object,
  tasks: { type: Array, required: true },
  taskWorkflow: { type: Map, required: true },
  busy: Boolean,
  openForm: { type: Function, required: true },
  performAction: { type: Function, required: true },
})
defineEmits(['new-task'])

const draft = computed(() => props.project.planning?.draft)
const active = computed(() => props.project.planning?.active)
const editing = computed(() => draft.value || active.value)
const taskById = computed(() => new Map(props.tasks.map(task => [task.id, task])))
const nameOf = id => taskById.value.get(id)?.title || '任务记录缺失'
const optionsForTasks = ids => ids.map(value => ({ value, label: nameOf(value) }))
const input = (key, label, options = {}) => ({ key, label, required: true, ...options })
const area = (key, label, options = {}) => input(key, label, { type: 'textarea', ...options })
const choice = (key, label, options, extra = {}) => input(key, label, { type: 'select', options, ...extra })

function save(base, updates) {
  return props.performAction('project.plan.save', {
    projectId: props.project.id, expectedRevision: base?.revision ?? 0,
    goal: base?.goal, inScope: base?.inScope, outOfScope: base?.outOfScope,
    milestones: base?.milestones ?? [], ...updates,
  }, '计划草案已保存')
}

function editBrief() {
  const base = editing.value
  props.openForm('项目目标与范围', [
    area('goal', '项目目标', { value: base?.goal || props.project.description }),
    area('inScope', '本轮范围', { value: base?.inScope, required: false, placeholder: '例如：修复账单重复导入', hint: '确认计划时必填。' }),
    area('outOfScope', '本轮排除（选填）', { value: base?.outOfScope, required: false }),
  ], values => save(base, values), {
    submitLabel: '保存草案',
  })
}

function editMilestone(milestone) {
  const base = editing.value
  props.openForm(milestone ? '编辑里程碑' : '添加里程碑', [
    input('title', '里程碑名称', { value: milestone?.title, placeholder: '例如：账单导入可靠性' }),
    area('outcome', '交付结果（选填）', { value: milestone?.outcome, required: false }),
  ], values => save(base, { milestones: milestone
    ? base.milestones.map(item => item.id === milestone.id ? { ...item, ...values } : item)
    : [...base.milestones, { ...values, tasks: [] }],
  }), { submitLabel: '保存到草案' })
}

function removeMilestone(milestone) {
  const base = editing.value
  props.openForm('移除里程碑', [], () => save(base, { milestones: base.milestones.filter(item => item.id !== milestone.id) }), {
    description: `将空里程碑「${milestone.title}」从计划草案移除。`, submitLabel: '移除里程碑',
  })
}

function editTask(milestone, placement) {
  const base = editing.value
  const alreadyPlanned = base.milestones.flatMap(item => item.tasks.map(task => task.taskId))
  const unused = props.tasks.filter(task => !alreadyPlanned.includes(task.id)).map(task => task.id)
  const predecessors = alreadyPlanned.filter(id => id !== placement?.taskId)
  const taskFields = placement ? [] : [choice('taskId', '研发任务', optionsForTasks(unused))]
  const milestoneOptions = base.milestones.map(item => ({ value: item.id, label: item.title }))
  props.openForm(placement ? '编辑任务安排' : '将任务加入计划', [
    ...taskFields,
    choice('milestoneId', '所属里程碑', milestoneOptions, { value: milestone.id }),
    choice('required', '完成要求', [{ value: 'yes', label: '里程碑必需任务' }, { value: 'no', label: '可选任务' }], { value: placement?.required === false ? 'no' : 'yes' }),
    ...(predecessors.length ? [choice('dependsOn', '前置任务', optionsForTasks(predecessors), {
      value: placement?.dependsOn || [], multiple: true, required: false, hint: '前置任务通过验收后，这项任务才可开始。',
    })] : []),
  ], values => {
    const next = { taskId: placement?.taskId || values.taskId, required: values.required === 'yes', dependsOn: values.dependsOn ?? [] }
    const milestones = base.milestones.map(item => {
      if (placement && item.id === milestone.id && item.id === values.milestoneId) {
        return { ...item, tasks: item.tasks.map(task => task.taskId === next.taskId ? next : task) }
      }
      const tasks = item.tasks.filter(task => task.taskId !== next.taskId)
      if (item.id === values.milestoneId) tasks.push(next)
      return { ...item, tasks }
    })
    return save(base, { milestones })
  }, { description: placement ? nameOf(placement.taskId) : '', submitLabel: '保存到草案' })
}

function dependentsFor(taskId) {
  return editing.value.milestones.flatMap(item => item.tasks).filter(task => task.dependsOn.includes(taskId)).map(task => task.taskId)
}

function removeTask(placement) {
  const base = editing.value
  const milestones = base.milestones.map(item => ({ ...item, tasks: item.tasks.filter(task => task.taskId !== placement.taskId) }))
  props.openForm('将任务移出计划', [], () => save(base, { milestones }), {
    description: `「${nameOf(placement.taskId)}」将回到未纳入计划的研发任务列表。`, submitLabel: '移出计划',
  })
}

function approve() {
  const base = draft.value
  const count = base.milestones.reduce((sum, item) => sum + item.tasks.length, 0)
  props.openForm('确认推进计划', [], () => props.performAction('project.plan.approve', {
    projectId: props.project.id, expectedRevision: base.revision,
  }, '推进计划已确认'), {
    description: `第 ${base.revision} 版计划含 ${base.milestones.length} 个里程碑、${count} 项任务。确认后按本版范围和前置条件执行。`,
    submitLabel: '确认并应用',
  })
}

const unplannedDraftCount = computed(() => props.tasks.length - (editing.value?.milestones.flatMap(item => item.tasks).length ?? 0))
</script>

<template>
  <section id="project-planning" class="panel space-top project-plan" aria-labelledby="project-plan-heading" tabindex="-1">
    <header class="panel-header">
      <div><h2 id="project-plan-heading"><Icon name="queue" :size="18" />项目推进计划</h2>
        <p v-if="view" class="plan-caption">已生效 · 第 {{ view.revision }} 版</p>
      </div>
      <div class="button-row">
        <button type="button" class="button button-small" :class="editing ? 'secondary' : 'primary'" :disabled="busy" @click="editBrief">{{ editing ? '编辑目标与范围' : '制定计划' }}</button>
        <button v-if="draft" type="button" class="button primary button-small" :disabled="busy || !draft.inScope" @click="approve">确认推进计划</button>
      </div>
    </header>

    <div v-if="view" class="plan-content">
      <dl class="plan-scope">
        <div><dt>本轮范围</dt><dd>{{ view.inScope }}</dd></div>
        <div v-if="view.outOfScope"><dt>本轮排除</dt><dd>{{ view.outOfScope }}</dd></div>
      </dl>
      <details v-for="milestone in view.milestones" :key="milestone.id" class="plan-milestone" open>
        <summary><strong>{{ milestone.title }}</strong><span v-if="milestone.requiredCount">{{ milestone.acceptedCount }} / {{ milestone.requiredCount }} 项必需任务已验收</span></summary>
        <p v-if="milestone.outcome" class="plan-caption">{{ milestone.outcome }}</p>
        <p v-if="!milestone.tasks.length" class="muted">尚未安排任务。</p>
        <ul v-else class="plan-list"><li v-for="item in milestone.tasks" :key="item.taskId">
          <div><a class="text-button" :href="`#projects/task/${item.taskId}`">{{ nameOf(item.taskId) }}</a>
            <span v-if="!item.required" class="badge badge-neutral">可选</span>
            <span v-if="item.activity" class="badge badge-neutral">{{ item.activity === 'paused' ? '已暂停' : '已归档' }}</span>
            <span v-if="item.stage === 'accepted'" class="badge badge-green">已验收</span>
            <span v-else-if="item.stage === 'dependency_changed'" class="badge badge-amber">请确认新修订</span>
            <span v-else-if="item.unmetDependencyIds?.length" class="badge badge-amber">等前置任务</span>
            <span v-else-if="item.stage === 'ready_to_handoff' && item.ready" class="badge badge-blue">可以推进</span>
            <span v-else-if="taskWorkflow.get(item.taskId)?.label" class="badge badge-neutral">{{ taskWorkflow.get(item.taskId).label }}</span>
          </div>
          <p v-if="item.dependsOn.length" class="plan-caption">前置任务 <template v-for="(id, index) in item.dependsOn" :key="id">{{ index ? '、' : '' }}<a :href="`#projects/task/${id}`">{{ nameOf(id) }}</a><template v-if="item.unmetDependencyIds?.includes(id)">（待验收）</template></template></p>
        </li></ul>
      </details>
      <details v-if="view.unplannedTaskIds?.length" class="plan-milestone">
        <summary><strong>未纳入计划</strong><span>{{ view.unplannedTaskIds.length }} 项任务</span></summary>
        <ul class="plan-list"><li v-for="id in view.unplannedTaskIds" :key="id"><a class="text-button" :href="`#projects/task/${id}`">{{ nameOf(id) }}</a></li></ul>
      </details>
    </div>
    <p v-else-if="!draft" class="empty">先定本轮目标和范围，再安排任务顺序。</p>

    <details v-if="editing" class="plan-editor" :open="Boolean(draft)">
      <summary><Icon name="settings" :size="16" />{{ draft ? `计划草案 · 第 ${draft.revision} 版` : '编辑任务安排' }}</summary>
      <div class="plan-content">
        <dl v-if="draft" class="plan-scope">
          <div><dt>项目目标</dt><dd>{{ draft.goal }}</dd></div>
          <div><dt>本轮范围</dt><dd>{{ draft.inScope || '确认前需填写' }}</dd></div>
          <div v-if="draft.outOfScope"><dt>本轮排除</dt><dd>{{ draft.outOfScope }}</dd></div>
        </dl>
        <div class="record-title"><strong>里程碑</strong><button type="button" class="button secondary button-small" :disabled="busy" @click="editMilestone()"><Icon name="plus" :size="15" />添加里程碑</button></div>
        <article v-for="milestone in editing.milestones" :key="milestone.id" class="plan-milestone">
          <header class="record-title"><div><h3>{{ milestone.title }}</h3><p v-if="milestone.outcome" class="plan-caption">{{ milestone.outcome }}</p></div><div class="button-row">
            <button type="button" class="text-button" :aria-label="`编辑里程碑 · ${milestone.title}`" :disabled="busy" @click="editMilestone(milestone)">编辑</button>
            <button v-if="unplannedDraftCount > 0" type="button" class="text-button" :disabled="busy" @click="editTask(milestone)">加入任务</button>
            <button v-if="!milestone.tasks.length" type="button" class="text-button" :aria-label="`移除里程碑 · ${milestone.title}`" :disabled="busy" @click="removeMilestone(milestone)">移除</button>
          </div></header>
          <ul v-if="milestone.tasks.length" class="plan-list"><li v-for="item in milestone.tasks" :key="item.taskId">
            <div class="record-title"><span>{{ nameOf(item.taskId) }}<small v-if="!item.required"> · 可选</small></span><div class="button-row">
              <button type="button" class="text-button" :disabled="busy" @click="editTask(milestone, item)">编辑安排</button>
              <button v-if="!dependentsFor(item.taskId).length" type="button" class="text-button" :disabled="busy" @click="removeTask(item)">移出计划</button>
            </div></div>
            <p v-if="item.dependsOn.length" class="plan-caption">前置任务 · {{ item.dependsOn.map(nameOf).join('、') }}</p>
            <p v-if="dependentsFor(item.taskId).length" class="plan-caption">后续任务 · {{ dependentsFor(item.taskId).map(nameOf).join('、') }}</p>
          </li></ul>
        </article>
        <button v-if="!unplannedDraftCount" type="button" class="text-button gutter-top" :disabled="busy" @click="$emit('new-task')">新建研发任务</button>
      </div>
    </details>
    <details v-if="project.planning?.history?.length" class="plan-editor">
      <summary><Icon name="history" :size="16" />历史计划（{{ project.planning.history.length }}）</summary>
      <div class="plan-content">
        <article v-for="past in project.planning.history.slice().reverse()" :key="past.revision" class="plan-milestone">
          <h3>计划修订 {{ past.revision }} · {{ past.goal }}</h3><p class="plan-caption">{{ past.inScope }}</p>
          <p v-if="past.outOfScope" class="plan-caption">本轮排除 · {{ past.outOfScope }}</p>
        </article>
      </div>
    </details>
  </section>
</template>

<style scoped>
.project-plan { overflow-wrap: anywhere; }
.plan-caption { font-size: 12px; line-height: 1.55; color: var(--muted); }
.panel-header .plan-caption { margin-top: 4px; }
.plan-content { padding: 12px 15px; }
.plan-scope { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px 14px; margin: 0 0 10px; }
.plan-scope dt { font-size: 12px; font-weight: 675; }
.plan-scope dd { margin: 4px 0 0; color: var(--muted); white-space: pre-wrap; }
.plan-milestone { margin-top: 8px; padding: 9px 11px; background: #f8f9fd; border: 1px solid var(--line); border-radius: 8px; }
.plan-milestone > summary { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; }
.plan-milestone > summary span, .plan-milestone h3 { font-size: 13px; }
.plan-milestone > summary span { color: var(--muted); }
.plan-milestone > p { margin-top: 4px; }
.plan-list { margin: 5px 0 0; padding: 0; list-style: none; }
.plan-list li { padding: 5px 0; border-top: 1px solid var(--line); }
.plan-list li .badge { margin-left: 6px; }
.plan-list .text-button { font-size: 12px; }
.plan-editor { border-top: 1px solid var(--line); }
.plan-editor > summary { display: flex; align-items: center; gap: 7px; padding: 10px 15px; }
@media (max-width: 680px) { .plan-scope { grid-template-columns: minmax(0, 1fr); } }
</style>
