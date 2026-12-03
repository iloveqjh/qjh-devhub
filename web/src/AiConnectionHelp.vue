<script setup>
import { computed, nextTick, ref, useId, watch } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  manualAvailable: Boolean,
  instructions: String,
  managedConfigured: Boolean,
  managedAvailable: Boolean,
  localConnection: Object,
  busy: Boolean,
})
const emit = defineEmits(['manual', 'start', 'submit', 'copied', 'connect', 'receipt'])

const titleId = useId()
const text = computed(() => props.instructions?.trim() || '')
const showInstructions = ref(false)
const instructionsField = ref(null)
const copyFeedback = ref('')

watch(text, () => {
  showInstructions.value = false
  copyFeedback.value = ''
})

async function copyInstructions() {
  const content = text.value
  if (!content) return
  try {
    await navigator.clipboard.writeText(content)
    if (content === text.value) {
      copyFeedback.value = '任务说明已复制。'
      emit('copied')
    }
  } catch {
    if (content !== text.value) return
    showInstructions.value = true
    copyFeedback.value = '浏览器无法自动复制，已选中任务说明。'
    await nextTick()
    instructionsField.value?.focus()
    instructionsField.value?.select()
  }
}
defineExpose({ copyInstructions })
</script>

<template>
  <section class="connection" :aria-labelledby="titleId">
    <h3 :id="titleId">手工交接</h3>
    <template v-if="text">
      <p>复制到你使用的 AI 对话，完成后带回报告或成品文件。</p>
      <div class="button-row">
        <button type="button" class="button primary" :disabled="busy" @click="copyInstructions"><Icon name="file" :size="16" />复制任务说明</button>
        <button type="button" class="button secondary" :disabled="busy" @click="$emit('submit')">带回 AI 的结果</button>
      </div>
      <details :open="showInstructions" @toggle="showInstructions = $event.target.open">
        <summary>预览任务说明</summary>
        <textarea ref="instructionsField" :value="text" aria-label="可复制的任务说明" readonly rows="5" @copy="emit('copied')"></textarea>
      </details>
      <p class="connection-feedback" role="status">{{ copyFeedback }}</p>
    </template>
    <template v-else-if="manualAvailable">
      <div class="button-row">
        <button type="button" class="button primary" :disabled="busy" @click="$emit('manual')">准备任务说明</button>
      </div>
    </template>
    <p v-else>请先处理当前任务的前置条件或范围变更。</p>
    <details v-if="localConnection" id="local-ai-connection" tabindex="-1" class="connection-mode">
      <summary>连接本机 AI <span class="connection-status" role="status">{{ localConnection.label }}</span></summary>
      <div class="button-row">
        <button v-if="localConnection.deliveryId" type="button" class="button secondary" @click="$emit('receipt', localConnection.deliveryId)">查看 AI 回传</button>
        <button type="button" class="button secondary" :disabled="busy" @click="$emit('connect', 'command')">用本机命令交接</button>
        <button type="button" class="button secondary" :disabled="busy" @click="$emit('connect', 'mcp')">用 MCP 交接</button>
      </div>
    </details>
    <details v-if="managedConfigured" class="connection-mode">
      <summary>在本机用 Codex 执行</summary>
      <template v-if="managedAvailable">
        <button type="button" class="button secondary" :disabled="busy" @click="$emit('start')">启动 Codex</button>
      </template>
      <p v-else>前往「本机运行与排查」查看状态。</p>
    </details>
  </section>
</template>

<style scoped>
.connection { display: grid; padding: 12px 4px 4px; gap: 9px; border-top: 1px solid var(--line); min-width: 0; }
.connection h3 { font-size: 15px; }
.connection p { font-size: 13px; line-height: 1.52; color: var(--muted); overflow-wrap: anywhere; }
.connection .connection-feedback { font-size: 12px; }
.connection-feedback:empty { position: absolute; }
details { font-size: 12px; color: var(--muted); }
summary { cursor: pointer; }
.connection-mode { border-top: 1px solid var(--line); padding-top: 9px; }
.connection-mode summary { font-size: 13px; color: var(--text); }
.connection-status { margin-inline-start: 6px; color: var(--muted); }
.connection-mode p, .connection-mode button { margin-top: 7px; }
textarea { width: 100%; resize: vertical; margin-top: 7px; padding: 7px; border: 1px solid var(--line); border-radius: 6px; line-height: 1.4; color: var(--text); }
</style>
