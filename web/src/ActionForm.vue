<script setup>
import { nextTick, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({ form: { type: Object, required: true }, busy: Boolean, error: String })
const emit = defineEmits(['submit', 'close'])
const values = ref(Object.fromEntries(props.form.fields.map(field => [field.key, field.value ?? ''])))
const fieldGroups = [
  { fields: props.form.fields.filter(field => !field.advanced) },
  { fields: props.form.fields.filter(field => field.advanced), label: props.form.advancedLabel || '更多选项' },
].filter(group => group.fields.length)
const dialog = ref(null)
const errorBanner = ref(null)
const instructionsField = ref(null)
const copyFeedback = ref('')
const showInstructions = ref(false)
const fileError = ref('')
const readingFile = ref(false)
let fileRequest = 0
const clipboardAvailable = typeof navigator.clipboard?.readText === 'function'

onMounted(async () => {
  await nextTick()
  const firstField = tabStops().find(control => control.matches('input, textarea, select'))
  const initialFocus = dialog.value.querySelector('.copy-instructions button') || firstField || dialog.value.querySelector('.modal-footer button') || dialog.value
  initialFocus.focus()
})

watch(() => props.form.submissionClosed, closed => {
  if (closed) errorBanner.value?.focus()
}, { flush: 'post' })

function controlAttributes(field) {
  return { id: 'action-field-' + field.key, 'aria-describedby': field.hint ? 'hint-' + field.key : undefined }
}
async function copyInstructions() {
  try {
    await navigator.clipboard.writeText(props.form.copyText)
    copyFeedback.value = props.form.copySuccess || '说明已复制。请发给 AI，再带回报告。'
  } catch {
    showInstructions.value = true
    copyFeedback.value = '请复制已选中的说明。'
    await nextTick()
    instructionsField.value?.focus()
    instructionsField.value?.select()
  }
}

async function readFile(event, field) {
  const request = ++fileRequest
  const file = event.target.files?.[0]
  fileError.value = ''
  readingFile.value = Boolean(file)
  if (!file) return
  if (field.maxBytes && file.size > field.maxBytes) {
    fileError.value = field.sizeError
    readingFile.value = false
    return
  }
  try {
    const content = await file.text()
    if (request === fileRequest) values.value[field.key] = content
  } catch {
    if (request === fileRequest) fileError.value = '文件读取失败，请重新选择或粘贴内容。'
  } finally {
    if (request === fileRequest) readingFile.value = false
  }
}
async function pasteReport(field) {
  const request = ++fileRequest
  fileError.value = ''
  readingFile.value = true
  try {
    const content = await navigator.clipboard.readText()
    if (request !== fileRequest) return
    if (!content.trim()) throw new Error()
    values.value[field.key] = content
  } catch {
    if (request === fileRequest) fileError.value = '没能从剪贴板读取报告。可以手动粘贴或选择报告文件。'
  } finally {
    if (request === fileRequest) {
      readingFile.value = false
      await nextTick()
      dialog.value?.querySelector('#action-field-' + field.key)?.focus()
    }
  }
}
function tabStops() {
  return [...dialog.value.querySelectorAll('input, textarea, select, button, summary')]
    .filter(control => !control.disabled && control.checkVisibility())
}

function onKeydown(event) {
  if (event.key === 'Escape' && !props.busy) emit('close')
  if (event.key !== 'Tab') return
  const controls = tabStops()
  if (!controls.length) {
    event.preventDefault()
    dialog.value.focus()
    return
  }
  const current = document.activeElement
  if (event.shiftKey && (current === controls[0] || !controls.includes(current))) {
    event.preventDefault()
    controls.at(-1).focus()
  } else if (!event.shiftKey && (current === controls.at(-1) || !controls.includes(current))) {
    event.preventDefault()
    controls[0].focus()
  }
}
</script>

<template>
  <div class="modal-background" @click.self="!busy && emit('close')">
    <section ref="dialog" class="modal" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="action-title" :aria-describedby="form.description ? 'action-description' : undefined" @keydown="onKeydown">
      <header class="modal-head">
        <div>
          <h2 id="action-title">{{ form.title }}</h2>
          <p v-if="form.description" id="action-description">{{ form.description }}</p>
        </div>
        <button class="icon-button" type="button" aria-label="关闭" :disabled="busy" @click="emit('close')"><Icon name="close" /></button>
      </header>
      <form @submit.prevent="!readingFile && !fileError && emit('submit', { ...values }, $event.submitter?.value === 'prepare-handoff')">
        <div v-if="fieldGroups.length || error || fileError" class="modal-fields">
          <ul v-if="form.reviewItems?.length" class="confirmation-checks" aria-label="本次验收依据">
            <li v-for="check in form.reviewItems" :key="check.criterion">
              <strong>{{ check.criterion }}</strong>
              <span v-if="check.reason">{{ check.reason }}</span>
            </li>
          </ul>
          <div v-if="form.alternative" class="field">
            <button type="button" class="button secondary" :disabled="busy || readingFile" @click="form.alternative({ ...values })">{{ form.alternativeLabel }}</button>
          </div>
          <div v-if="form.copyText && (!form.copyOnError || error)" class="field copy-instructions">
            <button type="button" class="button secondary button-small" :disabled="busy" @click="copyInstructions">{{ form.copyLabel }}</button>
            <details :open="showInstructions" @toggle="showInstructions = $event.target.open">
              <summary>查看要发给 AI 的说明</summary>
              <textarea ref="instructionsField" :value="form.copyText" aria-label="给 AI 的说明" readonly rows="5" />
            </details>
            <span v-if="copyFeedback" role="status">{{ copyFeedback }}</span>
          </div>
          <component v-for="group in fieldGroups" :key="group.label || 'main'" :is="group.label ? 'details' : 'div'" class="field-group" :class="{ 'form-advanced': group.label }">
          <summary v-if="group.label">{{ group.label }}</summary>
          <div v-for="field in group.fields" :key="field.key" class="field">
            <label :for="'action-field-' + field.key" :class="{ 'button secondary button-small restored-file-label': field.type === 'result-file' && field.value && values[field.key] === field.value }">
              {{ field.type === 'result-file' && field.value && values[field.key] === field.value ? '更换成品文件' : field.label }}
            </label>
            <select v-if="field.type === 'select'" v-bind="controlAttributes(field)" v-model="values[field.key]" :required="field.required" :multiple="field.multiple" :size="field.multiple ? Math.min(5, Math.max(2, field.options.length)) : undefined">
              <option v-if="!field.multiple && (!field.required || !field.value)" value="">{{ field.placeholder || '请选择…' }}</option>
              <option v-for="option in field.options" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
            <div v-else-if="field.type === 'file'" class="file-field">
              <button v-if="field.clipboard && clipboardAvailable" type="button" class="button secondary button-small" :disabled="busy || readingFile" @click="pasteReport(field)">从剪贴板粘贴</button>
              <input type="file" :aria-label="'选择文件 · ' + field.label" accept="application/json,.json" :disabled="busy || readingFile" @change="readFile($event, field)" />
              <textarea v-bind="controlAttributes(field)" v-model="values[field.key]" :readonly="readingFile" @input="fileError = ''" :placeholder="field.placeholder || '或粘贴 JSON 内容'" :required="field.required" rows="6" spellcheck="false" />
            </div>
            <template v-else-if="field.type === 'attachment' || field.type === 'result-file'">
              <input v-bind="controlAttributes(field)" type="file" :accept="field.type === 'attachment' ? '.png,.txt,image/png,text/plain' : undefined"
                :class="{ 'restored-file-input': field.type === 'result-file' && field.value && values[field.key] === field.value }"
                :required="field.required && !values[field.key]" @change="values[field.key] = $event.target.files?.[0] || ''" />
              <small v-if="field.value && values[field.key] === field.value">已选 {{ field.value.name }}</small>
            </template>
            <textarea v-else-if="field.type === 'textarea'" v-bind="controlAttributes(field)" v-model="values[field.key]" :placeholder="field.placeholder" :required="field.required" :readonly="field.readonly || form.submissionClosed" :maxlength="field.maxlength" :rows="field.rows || 3" />
            <input v-else v-bind="controlAttributes(field)" v-model="values[field.key]" :type="field.type || 'text'" :min="field.min" :step="field.step" :required="field.required" :placeholder="field.placeholder" autocomplete="off" />
            <small v-if="field.hint" :id="'hint-' + field.key">{{ field.hint }}</small>
          </div>
          </component>
          <div v-if="error || fileError" ref="errorBanner" class="error-banner" role="alert" :tabindex="form.submissionClosed ? -1 : undefined">{{ fileError || error }}</div>
        </div>
        <footer class="modal-footer">
          <button class="button secondary" type="button" :disabled="busy" @click="emit('close')">取消</button>
          <button class="button" :class="form.prepareHandoff && values.criteria?.trim() ? 'secondary' : 'primary'" type="submit" :disabled="busy || readingFile || Boolean(fileError) || form.submissionClosed">{{ busy ? '处理中…' : readingFile ? '正在读取文件…' : form.submitLabel || '保存' }}</button>
          <button v-if="form.prepareHandoff && values.criteria?.trim()" class="button primary" type="submit" value="prepare-handoff" :disabled="busy">保存并准备交接</button>
        </footer>
      </form>
    </section>
  </div>
</template>

<style scoped>
.modal-head > div, .modal-fields { min-width: 0; overflow-wrap: anywhere; }
.modal-head > .icon-button { flex-shrink: 0; }
.field > label { font-weight: 620; }
.restored-file-input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.restored-file-label { justify-self: start; cursor: pointer; }
.field:focus-within > .restored-file-label { outline: 2px solid var(--primary); outline-offset: 2px; }
.confirmation-checks { margin: 0; padding-left: 20px; overflow-wrap: anywhere; }
.confirmation-checks li + li { margin-top: 8px; }
.confirmation-checks span { display: block; white-space: pre-wrap; }
</style>
