<script setup lang="ts">
import { ref } from "vue"
import BoardCreationEditor from "./BoardCreationEditor.vue"
import { validateBoardSchemaDraft } from "../domain/schema"
import type { Preset, WorkspaceCreationDraft } from "../domain/seeds"

const props = defineProps<{
  createWorkspace: (payload: { title: string; preset: Preset; config?: WorkspaceCreationDraft }) => Promise<void>
}>()
const emit = defineEmits<{ (event: "close"): void; (event: "busy", value: boolean): void }>()
const title = ref("")
const preset: Preset = "blank"
const error = ref("")
const creating = ref(false)
const configDraft = ref<WorkspaceCreationDraft | null>(null)
const configErrors = ref<string[]>([])

async function handleCreate() {
  if (creating.value) return
  if (!title.value.trim()) { error.value = "Workspace title is required"; return }
  error.value = ""
  configErrors.value = []
  creating.value = true
  emit("busy", true)
  try {
    if (configDraft.value) {
      const validation = validateBoardSchemaDraft(configDraft.value)
      if (!validation.valid) { configErrors.value = validation.errors.map(item => item.message); return }
    }
    await props.createWorkspace({ title: title.value.trim(), preset, ...(configDraft.value ? { config: configDraft.value } : {}) })
    emit("close")
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Workspace could not be created"
  } finally {
    creating.value = false
    emit("busy", false)
  }
}
</script>

<template>
  <section class="dialog dialog-window-content workspace-create-dialog">
    <form novalidate :aria-busy="creating" @submit.prevent="handleCreate">
      <div class="workspace-create-content">
        <div class="workspace-create-form ui-stack">
          <label><span>Title</span><input v-model="title" autofocus required placeholder="e.g. Reading List" :disabled="creating" /></label>
          <BoardCreationEditor v-model="configDraft" :preset="preset" :disabled="creating" />
        </div>
      </div>
      <div v-if="error || configErrors.length" class="workspace-create-feedback">
        <p v-if="error" role="alert" class="form-error">{{ error }}</p>
        <ul v-else class="form-error" role="alert"><li v-for="(message, index) in configErrors" :key="index">{{ message }}</li></ul>
      </div>

      <div class="dialog-actions workspace-create-actions">
        <button class="button button-quiet" type="button" :disabled="creating" @click="emit('close')">Cancel</button>
        <button class="button button-primary" type="submit" :disabled="creating">{{ creating ? 'Creating…' : 'Create' }}</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.workspace-create-dialog { box-sizing: border-box; block-size: 100%; display: flex; flex-direction: column; }
.workspace-create-dialog form { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.workspace-create-content { padding: var(--focus-room); flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.workspace-create-feedback { flex: 0 0 auto; max-height: 25%; overflow: auto; }
.workspace-create-feedback ul { padding-inline-start: var(--space-5); }
.workspace-create-actions { flex: 0 0 auto; margin-top: 0; padding-top: var(--space-4); border-top: 2px solid var(--line); }
.workspace-create-content :deep(.creation-config) { padding-bottom: var(--space-1); }
@media (max-width: 520px) { .workspace-create-form { margin: var(--space-3) 0; } }
</style>
