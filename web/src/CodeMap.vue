<script setup>
import { computed, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { branchTaskCounts, codeMatches, parseCodeQuery } from './code-map-view.js'
import { checkDeliveryFields } from '../../src/delivery-json.mjs'

const props = defineProps({
  projectId: { type: String, required: true },
  modular: Boolean,
  initialFeatureId: { type: String, default: '' },
  features: { type: Array, required: true },
  codeLinks: { type: Array, required: true },
  tasks: { type: Array, required: true },
  taskWorkflow: { type: Map, required: true },
  busy: Boolean,
  openForm: { type: Function, required: true },
  performAction: { type: Function, required: true },
  quickAction: { type: Function, required: true },
  notify: { type: Function, required: true },
})
defineEmits(['create-task'])

const featureTypes = {
  component: { label: '组件', icon: 'project', tone: 'blue' },
  module: { label: '模块', icon: 'queue', tone: 'neutral' },
  feature: { label: '功能', icon: 'check', tone: 'green' },
}
const codeTypes = {
  page: '页面', api: '接口', core: '核心逻辑', data: '数据', test: '测试', docs: '文档',
}
const selectedId = ref(props.initialFeatureId)
const query = ref('')
const collapsed = ref(new Set())
const filePageSize = 12
const fileLimit = ref(filePageSize)
const childPageSize = 8
const childLimit = ref(childPageSize)
const maxManifestBytes = 4 * 1024 * 1024
const manifestSizeError = '功能地图 JSON 超过 4 MiB，请按模块拆成多份后导入。'
const stagedImport = ref(null)
const nodes = computed(() => props.features.filter(node => node.projectId === props.projectId))
const largeMap = computed(() => nodes.value.length > 40)
const nodeById = computed(() => new Map(nodes.value.map(node => [node.id, node])))
const links = computed(() => props.codeLinks.filter(link => link.projectId === props.projectId && nodeById.value.has(link.featureId)))
const fileFeatures = computed(() => {
  const current = new Map()
  for (const link of links.value) {
    const key = fileIdentity(link)
    if (!current.has(key)) current.set(key, new Set())
    current.get(key).add(link.featureId)
  }
  return current
})
const projectTasks = computed(() => props.tasks.filter(task => task.projectId === props.projectId))
const branchCounts = computed(() => branchTaskCounts(nodeById.value, projectTasks.value, props.taskWorkflow))
const selected = computed(() => nodeById.value.get(selectedId.value))
const selectedLinks = computed(() => links.value.filter(link => link.featureId === selectedId.value))
const selectedTasks = computed(() => projectTasks.value.filter(task => task.featureId === selectedId.value))
const availableTasks = computed(() => projectTasks.value.filter(task => (!task.activity || task.activity === 'active') && task.featureId !== selectedId.value))
const selectedAncestry = computed(() => ancestors(selected.value))
watch(selectedId, () => { childLimit.value = childPageSize })
const children = computed(() => {
  const byParent = new Map()
  for (const node of nodes.value) {
    const parent = nodeById.value.has(node.parentId) ? node.parentId : null
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent).push(node)
  }
  for (const group of byParent.values()) group.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return byParent
})
const selectedChildren = computed(() => children.value.get(selectedId.value) ?? [])

function ancestors(node) {
  const result = []
  const seen = new Set()
  for (let current = node; current && !seen.has(current.id); current = nodeById.value.get(current.parentId)) {
    result.unshift(current)
    seen.add(current.id)
  }
  return result
}

function nodeLabel(node) {
  return ancestors(node).map(part => part.name).join(' / ')
}

function normalizePath(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

const search = computed(() => parseCodeQuery(query.value))
const normalizedQuery = computed(() => search.value.text)
watch(query, () => { fileLimit.value = filePageSize })
const matchedFiles = computed(() => {
  if (!normalizedQuery.value) return []
  const matches = new Map()
  for (const link of links.value) {
    if (!codeMatches(link, search.value)) continue
    const key = fileIdentity(link)
    if (!matches.has(key)) matches.set(key, { key, path: link.path, repository: link.repository, featureIds: new Set() })
    matches.get(key).featureIds.add(link.featureId)
  }
  return [...matches.values()].sort((a, b) => a.path.localeCompare(b.path))
})
const nodeSearchText = computed(() => new Map(nodes.value.map(node => [node.id, `${nodeLabel(node)} ${node.description ?? ''}`.toLowerCase()])))
const visibleIds = computed(() => {
  if (!normalizedQuery.value) return null
  const found = new Set(matchedFiles.value.flatMap(file => [...file.featureIds]))
  for (const [id, text] of nodeSearchText.value) {
    if (text.includes(normalizedQuery.value)) found.add(id)
  }
  return new Set([...found].flatMap(id => ancestors(nodeById.value.get(id))).map(node => node.id))
})
const treeRows = computed(() => {
  const result = []
  const visited = new Set()
  function walk(parent, depth) {
    for (const node of children.value.get(parent) || []) {
      if (visited.has(node.id) || (visibleIds.value && !visibleIds.value.has(node.id))) continue
      visited.add(node.id)
      const hasChildren = (children.value.get(node.id) || []).some(child => !visibleIds.value || visibleIds.value.has(child.id))
      const expanded = Boolean(visibleIds.value) || !collapsed.value.has(node.id)
      result.push({ node, depth, hasChildren, expanded })
      if (expanded && hasChildren) walk(node.id, depth + 1)
    }
  }
  walk(null, 0)
  return result
})

watch([nodes, () => props.initialFeatureId, largeMap], ([list, initial, large], previous) => {
  if (large && !previous?.[2]) {
    collapsed.value = new Set(children.value.keys())
    if (selectedId.value) selectNode(selectedId.value)
  }
  if (initial && (!previous || initial !== previous[1] || !selectedId.value) && nodeById.value.has(initial)) selectNode(initial)
  if ((!selectedId.value || !nodeById.value.has(selectedId.value)) && list.length) {
    const first = large ? children.value.get(null)?.[0] : list.find(node => node.kind === 'feature')
    selectNode((first || list[0]).id)
  }
}, { immediate: true })

function selectNode(id) {
  const node = nodeById.value.get(id)
  if (!node) return
  const nextCollapsed = new Set(collapsed.value)
  for (const ancestor of ancestors(node).slice(0, -1)) nextCollapsed.delete(ancestor.id)
  collapsed.value = nextCollapsed
  if (visibleIds.value && !visibleIds.value.has(id)) query.value = ''
  selectedId.value = id
}

function toggleNode(id) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else {
    next.add(id)
    if (selectedAncestry.value.some(node => node.id === id)) selectedId.value = id
  }
  collapsed.value = next
}

function fileIdentity(link) {
  return JSON.stringify([link.repository ?? '', normalizePath(link.path)])
}

function siblingFeatures(link) {
  return [...(fileFeatures.value.get(fileIdentity(link)) ?? [])].filter(id => id !== link.featureId).map(id => nodeById.value.get(id))
}

function referencePosition(link) {
  if (!link.lineStart) return ''
  return `:${link.lineStart}${link.lineEnd && link.lineEnd !== link.lineStart ? `–${link.lineEnd}` : ''}`
}

async function copyReference(link) {
  const position = `${link.path}${link.lineStart ? `:${link.lineStart}` : ''}`
  try {
    await navigator.clipboard.writeText(position)
    props.notify('已复制代码位置')
  } catch {
    props.notify('无法访问剪贴板，可选中路径手动复制。')
  }
}

const field = (key, label, options = {}) => ({ key, label, required: true, ...options })
const choice = (key, label, options, settings = {}) => field(key, label, { type: 'select', options, ...settings })
const words = (key, label, options = {}) => field(key, label, { type: 'textarea', required: false, ...options })
const option = (value, label) => ({ value, label })

function allowedKinds(parent) {
  if (!parent) return ['component', 'module', 'feature']
  return parent.kind === 'feature' ? ['feature'] : ['module', 'feature']
}

function newNode(parent = null) {
  const kinds = allowedKinds(parent)
  props.openForm(parent ? '添加下级功能' : '添加功能或模块', [
    field('name', '叫什么？', { placeholder: '例如：CSV 导入' }),
    ...(kinds.length > 1 ? [choice('kind', '类型', kinds.map(kind => option(kind, featureTypes[kind].label)), { value: 'feature' })] : []),
    words('description', '功能说明（选填）'),
  ], async values => {
    const node = await props.performAction('feature.create', { kind: 'feature', ...values, projectId: props.projectId, parentId: parent?.id ?? null }, '已加入功能地图')
    query.value = ''
    selectNode(node.id)
  }, { description: parent ? nodeLabel(parent) : '', submitLabel: '添加到功能地图' })
}

function editNode(node) {
  const parentOptions = nodes.value.filter(candidate => !ancestors(candidate).some(part => part.id === node.id) &&
    allowedKinds(candidate).includes(node.kind)).map(candidate => option(candidate.id, nodeLabel(candidate)))
  props.openForm('编辑功能条目', [
    field('name', '名称', { value: node.name }),
    words('description', '功能说明（选填）', { value: node.description }),
    ...(node.kind === 'component' ? [] : [choice('parentId', '上级条目', [option('root', '项目顶层'), ...parentOptions], { value: node.parentId || 'root' })]),
  ], values => props.performAction('feature.update', { ...values, parentId: values.parentId && values.parentId !== 'root' ? values.parentId : null,
    id: node.id, expectedRevision: node.revision }, '已更新功能条目'), { submitLabel: '保存条目' })
}

function editCode(node, link = null) {
  props.openForm(link ? '编辑代码位置' : '关联代码位置', [
    field('path', '仓库内文件路径', { value: link?.path, placeholder: '例如：src/payments/refund.ts' }),
    choice('kind', '代码类别', Object.entries(codeTypes).map(([value, label]) => option(value, label)), { value: link?.kind || 'core' }),
    field('repository', '仓库别名', { value: link?.repository, required: false, advanced: true }),
    field('symbol', '函数、类或接口', { value: link?.symbol, required: false, advanced: true }),
    field('lineStart', '起始行', { value: link?.lineStart, required: false, advanced: true, type: 'number', min: 1 }),
    field('lineEnd', '结束行', { value: link?.lineEnd, required: false, advanced: true, type: 'number', min: 1 }),
    field('gitRef', 'Git 提交 SHA', { value: link?.gitRef, required: false, advanced: true }),
    words('note', '用途', { value: link?.note, advanced: true }),
  ], ({ lineStart, lineEnd, ...values }) => {
    const start = lineStart === '' ? undefined : Number(lineStart)
    const end = lineEnd === '' ? undefined : Number(lineEnd)
    if (end !== undefined && (start === undefined || end < start)) throw new Error('请填写起始行，结束行不能早于起始行。')
    const payload = { ...values, featureId: node.id, lineStart: start ?? null, lineEnd: end ?? null }
    if (link) return props.performAction('feature.updateCode', { ...payload, id: link.id, expectedRevision: link.revision ?? 1 }, '已更新代码位置')
    return props.performAction('feature.linkCode', payload, '已关联代码')
  }, { description: nodeLabel(node), advancedLabel: '仓库、符号与版本', submitLabel: link ? '保存代码位置' : '关联代码' })
}

function unlinkCode(node, link) {
  props.openForm('解除代码关联', [], () => props.performAction('feature.unlinkCode', { id: link.id, featureId: node.id }, '已移除代码关联'),
    { description: `从「${node.name}」移除 ${link.path}${referencePosition(link)}。`, submitLabel: '移除关联' })
}

function connectTask(node) {
  const taskOptions = availableTasks.value.map(task => ({ id: task.id, featureId: task.featureId, title: task.title, revision: task.revision }))
  props.openForm('关联研发任务', [choice('id', '选择一个已有任务', taskOptions.map(task => {
    const previous = nodeById.value.get(task.featureId)
    return option(task.id, previous ? `${task.title}（当前：${nodeLabel(previous)}）` : task.title)
  }))], ({ id }) => {
    const task = taskOptions.find(item => item.id === id)
    return props.performAction('task.setFeature', { id, featureId: node.id, expectedRevision: task.revision,
      ...(props.modular && task.featureId !== node.id && { workScope: '' }) }, '已关联研发任务')
  },
  { description: nodeLabel(node), submitLabel: '关联任务' })
}

function startImport() {
  props.openForm('导入功能地图', [field('manifest', '功能地图 JSON', {
    type: 'file', value: stagedImport.value ? JSON.stringify(stagedImport.value.manifest, null, 2) : '',
    maxBytes: maxManifestBytes, sizeError: manifestSizeError,
    placeholder: '{"schemaVersion":1,"features":[{"key":"import","kind":"feature","name":"账单导入"}]}',
  })], async ({ manifest }) => {
    if (manifest.length > maxManifestBytes || new Blob([manifest]).size > maxManifestBytes) throw new Error(manifestSizeError)
    let parsed
    try { parsed = JSON.parse(manifest) } catch { throw new Error('JSON 无法解析，请检查文件或粘贴的内容。') }
    checkDeliveryFields(manifest)
    const result = await props.performAction('feature.previewImport', { projectId: props.projectId, manifest: parsed })
    stagedImport.value = { manifest: parsed, result }
  }, { submitLabel: '预览导入' })
}

async function applyImport() {
  const preview = stagedImport.value
  const imported = await props.quickAction('feature.import', { projectId: props.projectId, manifest: preview.manifest, previewDigest: preview.result.previewDigest }, '功能地图已导入')
  if (imported) {
    stagedImport.value = null
    query.value = ''
  }
}
</script>

<template>
  <section class="panel code-map" aria-labelledby="code-map-title">
    <header class="panel-header">
      <h2 id="code-map-title"><Icon name="overview" :size="18" />功能地图</h2>
      <div class="button-row">
        <button class="button secondary button-small" type="button" :disabled="busy" @click="startImport">{{ stagedImport ? '修改导入清单' : '批量导入' }}</button>
        <button v-if="nodes.length" class="button primary button-small" type="button" :disabled="busy" @click="newNode()"><Icon name="plus" :size="15" />添加功能或模块</button>
      </div>
    </header>
    <section v-if="stagedImport" class="import-preview" aria-label="功能地图导入预览">
      <div class="record-title"><h3>导入预览</h3><button class="text-button" type="button" @click="stagedImport = null">关闭预览</button></div>
      <p>新增 {{ stagedImport.result.addedFeatures }} 个条目、{{ stagedImport.result.addedCodeLinks }} 处代码引用<span v-if="stagedImport.result.existingFeatures">，保留 {{ stagedImport.result.existingFeatures }} 个已有条目</span>。</p>
      <details><summary>查看 {{ stagedImport.result.entries.length }} 个条目</summary><ul>
        <li v-for="entry in stagedImport.result.entries" :key="entry.key">{{ featureTypes[entry.kind]?.label }} · {{ entry.name }}<small v-if="entry.codeLinks">{{ entry.codeLinks }} 处代码引用</small></li>
      </ul></details>
      <button v-if="stagedImport.result.addedFeatures || stagedImport.result.addedCodeLinks" class="button primary button-small" type="button" :disabled="busy" @click="applyImport">确认导入</button>
      <span v-else role="status">清单中的条目和代码位置都已存在。</span>
    </section>
    <div v-if="nodes.length" class="search-strip">
      <label class="field"><span>搜索功能或代码</span><input v-model="query" type="search" maxlength="520" placeholder="功能名称、代码符号或文件路径，可带行号" /></label>
    </div>
    <section v-if="matchedFiles.length" class="reverse-results" aria-label="从代码反查功能">
      <h3>从代码反查功能 · {{ matchedFiles.length }} 个文件</h3>
      <details v-for="file in matchedFiles.slice(0, fileLimit)" :key="file.key" open>
        <summary><template v-if="file.repository">{{ file.repository }} · </template><code>{{ file.path }}</code></summary>
        <ul>
          <li v-for="id in file.featureIds" :key="id"><button class="text-button" type="button" @click="selectNode(id)">{{ nodeLabel(nodeById.get(id)) }} <Icon name="arrow" :size="13" /></button></li>
        </ul>
      </details>
      <button v-if="matchedFiles.length > fileLimit" class="text-button" type="button" @click="fileLimit += filePageSize">再显示 {{ Math.min(filePageSize, matchedFiles.length - fileLimit) }} 个文件</button>
    </section>
    <div v-if="!nodes.length" class="map-empty">
      <p>{{ modular ? '先写一项可以单独验收的功能，例如「课表导入」。' : '添加一个功能，就能关联代码和任务。' }}</p>
      <button class="button primary" type="button" :disabled="busy" @click="newNode()"><Icon name="plus" :size="16" />添加第一项功能</button>
    </div>
    <div v-else class="map-grid">
      <nav class="tree-nav" :class="{ 'large-tree': largeMap }" aria-label="项目功能层级">
        <div v-if="!treeRows.length" class="empty">没有匹配的功能或代码。</div>
        <ul v-else>
          <li v-for="row in treeRows" :key="row.node.id" class="tree-row" :class="[`tree-level-${Math.min(row.depth, 7)}`, { 'tree-active': row.node.id === selectedId }]">
            <button v-if="row.hasChildren && !normalizedQuery" class="map-disclosure" type="button" :class="{ 'map-expanded': row.expanded }" :aria-expanded="row.expanded"
              :aria-label="`${row.expanded ? '折叠' : '展开'} ${row.node.name}`" @click="toggleNode(row.node.id)"><Icon name="chevron" :size="15" /></button>
            <span v-else class="map-leaf"><Icon :name="featureTypes[row.node.kind]?.icon || 'file'" :size="15" /></span>
            <button class="map-node" type="button" :aria-current="row.node.id === selectedId ? 'true' : undefined" :title="nodeLabel(row.node)" @click="selectNode(row.node.id)">
              <span>{{ row.node.name }}</span><span class="badge" :class="'badge-' + (featureTypes[row.node.kind]?.tone || 'neutral')">{{ featureTypes[row.node.kind]?.label }}</span>
            </button>
          </li>
        </ul>
      </nav>
      <article v-if="selected && (!visibleIds || visibleIds.has(selected.id))" class="map-detail">
        <header class="map-detail-header">
          <div><p v-if="selectedAncestry.length > 1" class="map-breadcrumb">{{ selectedAncestry.slice(0, -1).map(item => item.name).join(' / ') }}</p><h3>{{ selected.name }}</h3></div>
          <div class="button-row"><button class="button secondary button-small" type="button" :disabled="busy" @click="editNode(selected)">编辑</button><button class="button secondary button-small" type="button" :disabled="busy || selectedAncestry.length >= 8" @click="newNode(selected)">添加下级</button></div>
        </header>
        <p v-if="selected.description" class="map-description">{{ selected.description }}</p>
        <section v-if="selectedChildren.length" class="map-section" aria-label="下级功能与任务进度">
          <div class="record-title"><h4>下级条目 · {{ selectedChildren.length }}</h4>
            <span v-if="branchCounts.has(selected.id)" class="map-count" title="本项和下级仍在项目中的任务，排除暂停和归档">任务已验收 {{ branchCounts.get(selected.id).accepted }} / {{ branchCounts.get(selected.id).tasks }}</span>
          </div>
          <ul class="module-children"><li v-for="child in selectedChildren.slice(0, childLimit)" :key="child.id">
            <button class="text-button" type="button" @click="selectNode(child.id)">{{ child.name }}</button>
            <span v-if="branchCounts.has(child.id)" class="map-count">已验收 {{ branchCounts.get(child.id).accepted }} / {{ branchCounts.get(child.id).tasks }} 项任务</span>
          </li></ul>
          <button v-if="selectedChildren.length > childLimit" class="text-button" type="button" @click="childLimit += childPageSize">再显示 {{ Math.min(childPageSize, selectedChildren.length - childLimit) }} 个下级条目</button>
        </section>
        <section class="map-section" aria-label="关联代码位置">
          <div class="record-title"><h4>代码位置 · {{ selectedLinks.length }}</h4><button class="button secondary button-small" type="button" :disabled="busy" @click="editCode(selected)">关联代码</button></div>
          <article v-for="link in selectedLinks" :key="link.id" class="map-reference">
            <div class="reference-top"><span class="badge badge-blue">{{ codeTypes[link.kind] || link.kind }}</span><code>{{ link.repository ? `${link.repository} · ` : '' }}{{ link.path }}{{ referencePosition(link) }}</code></div>
            <p v-if="link.symbol || link.gitRef" class="reference-meta"><code v-if="link.symbol">{{ link.symbol }}</code><code v-if="link.gitRef" :title="link.gitRef">{{ link.gitRef.slice(0, 12) }}</code></p>
            <p v-if="link.note" class="reference-note">{{ link.note }}</p>
            <div v-if="siblingFeatures(link).length" class="shared-links"><small>同文件也用于</small><button v-for="sibling in siblingFeatures(link)" :key="sibling.id" class="text-button" type="button" @click="selectNode(sibling.id)">{{ nodeLabel(sibling) }}</button></div>
            <div class="button-row map-reference-actions">
              <button class="text-button" type="button" @click="copyReference(link)">复制位置</button>
              <details><summary>管理关联</summary><div class="button-row"><button class="text-button" type="button" :disabled="busy" @click="editCode(selected, link)">编辑位置</button><button class="text-button" type="button" :disabled="busy" @click="unlinkCode(selected, link)">解除关联</button></div></details>
            </div>
          </article>
        </section>
        <section class="map-section" aria-label="本条目关联的研发任务">
          <div class="record-title"><h4>研发任务 · {{ selectedTasks.length }}</h4><div v-if="!modular || (selected.kind === 'feature' && !selectedChildren.length)" class="button-row">
            <button v-if="availableTasks.length" class="button secondary button-small" type="button" :disabled="busy" @click="connectTask(selected)">关联任务</button>
            <button class="button secondary button-small" type="button" :disabled="busy" @click="$emit('create-task', selected)"><Icon name="plus" :size="15" />从此功能建任务</button>
          </div></div>
          <p v-if="modular && (selected.kind !== 'feature' || selectedChildren.length)">为具体的下级功能建任务。</p>
          <ul v-if="selectedTasks.length" class="map-tasks"><li v-for="task in selectedTasks" :key="task.id"><a class="text-button" :href="`#projects/task/${task.id}`">{{ task.title }} <Icon name="arrow" :size="13" /></a><span v-if="taskWorkflow.get(task.id)" class="badge badge-neutral">{{ taskWorkflow.get(task.id).label }}</span></li></ul>
        </section>
      </article>
    </div>
  </section>
</template>

<style scoped>
.map-empty { padding: clamp(16px, 3.5vw, 29px); }
.map-empty p { margin-bottom: 12px; color: var(--muted); line-height: 1.5; }
.map-reference-actions details { margin: 0; }
.search-strip, .reverse-results, .import-preview { padding: 13px 15px; border-bottom: 1px solid var(--line); }
.search-strip .field { max-width: 560px; }
.reverse-results h3, .import-preview h3 { font-size: 13px; font-weight: 670; }
.reverse-results summary { padding: 7px 0; overflow-wrap: anywhere; cursor: pointer; }
.reverse-results ul, .import-preview ul { margin: 3px 0 8px; padding-left: 22px; }
.import-preview p { margin: 7px 0; color: var(--muted); }
.import-preview li { padding: 3px 0; }
.import-preview li small { margin-left: 8px; }
.import-preview details { margin: 8px 0; }
.import-preview summary { cursor: pointer; }
.import-preview ul { max-height: 16rem; overflow-y: auto; }
.large-tree { max-height: 70vh; overflow: auto; }
.module-children { list-style: none; padding: 0; margin: 5px 0 0; }
.module-children li { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 5px 0; }
.module-children button { text-align: start; overflow-wrap: anywhere; }
.map-count { color: var(--muted); font-size: 12px; white-space: nowrap; }
.map-grid { display: grid; grid-template-columns: minmax(220px, 31%) minmax(0, 1fr); }
.tree-nav { min-width: 0; padding: 8px; border-right: 1px solid var(--line); }
.tree-nav ul, .map-tasks { margin: 0; padding: 0; list-style: none; }
.tree-row { display: flex; align-items: center; min-height: 36px; border-radius: 7px; padding-right: 4px; }
.tree-row:hover { background: #f8f7fc; }
.tree-row.tree-active { color: var(--primary-dark); background: #eeecff; }
.tree-level-1 { margin-left: 12px; }
.tree-level-2 { margin-left: 24px; }
.tree-level-3 { margin-left: 36px; }
.tree-level-4 { margin-left: 48px; }
.tree-level-5 { margin-left: 60px; }
.tree-level-6 { margin-left: 72px; }
.tree-level-7 { margin-left: 84px; }
.map-disclosure, .map-leaf { display: grid; align-items: center; place-items: center; width: 27px; align-self: stretch; flex-shrink: 0; color: var(--muted); }
.map-disclosure { padding: 0; background: transparent; border: 0; border-radius: 7px; }
.map-disclosure:hover { color: var(--primary); background: #e6e1ff; }
.map-expanded svg { transform: rotate(90deg); }
.map-node { display: flex; min-width: 0; flex: 1; gap: 4px; align-items: center; justify-content: space-between; padding: 4px 0; text-align: start; background: transparent; color: inherit; border: 0; border-radius: 6px; font-size: 12px; font-weight: 640; }
.map-node span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.map-detail { min-width: 0; padding: 15px; }
.map-detail-header { display: flex; justify-content: space-between; align-items: end; gap: 8px; flex-wrap: wrap; }
.map-detail-header h3 { color: var(--text); overflow-wrap: anywhere; font-size: 19px; }
.map-breadcrumb { margin-bottom: 4px; overflow-wrap: anywhere; color: var(--muted); font-size: 12px; line-height: 1.4; }
.map-description { margin: 7px 0; color: var(--muted); line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.map-section { margin-top: 14px; padding-top: 13px; border-top: 1px solid var(--line); }
.map-section > p { padding-top: 6px; font-size: 12px; }
.map-reference { margin-top: 7px; padding: 8px 10px; background: #f9faff; border: 1px solid #eceff7; border-radius: 8px; }
.reference-top, .reference-meta, .shared-links { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
.reference-top code, .reference-meta code { min-width: 0; font-size: 12px; overflow-wrap: anywhere; }
.reference-meta { padding: 3px 0; color: var(--muted); }
.reference-note, .shared-links { margin-top: 2px; overflow-wrap: anywhere; }
.reference-note { white-space: pre-wrap; font-size: 12px; line-height: 1.5; }
.shared-links .text-button, .map-reference-actions .text-button, .map-tasks .text-button { font-size: 12px; overflow-wrap: anywhere; text-align: left; }
.map-reference-actions { margin-top: 3px; }
.map-tasks { margin-top: 6px; }
.map-tasks li { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
@media (max-width: 780px) {
  .large-tree { max-height: 40vh; }
  .map-grid { grid-template-columns: minmax(0, 1fr); }
  .tree-nav { border-right: 0; border-bottom: 1px solid var(--line); }
}
</style>
