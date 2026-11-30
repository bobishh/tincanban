<script setup lang="ts">
import { ref, shallowRef } from "vue"
import { noteColors, type CardPaperDraft, type NoteColor, type NoteDrawing } from "../domain/cardPaper"
import NoteSketch from "./NoteSketch.vue"

const props = defineProps<{
  draft: CardPaperDraft
  save: (value: CardPaperDraft) => Promise<void>
  archive?: (id: string) => Promise<void>
}>()
const emit = defineEmits<{ close: [] }>()
const title = ref(props.draft.title)
const content = ref(props.draft.content)
const color = ref<NoteColor | undefined>(props.draft.color)
const drawing = shallowRef<NoteDrawing>(props.draft.drawing ?? [])
const sketchOpen = ref(drawing.value.length > 0)
const saving = ref(false)
const error = ref("")

async function submit(action: () => Promise<void>) {
  if (saving.value) return
  saving.value = true
  error.value = ""
  try { await action(); emit("close") }
  catch (caught) { error.value = caught instanceof Error ? caught.message : String(caught) }
  finally { saving.value = false }
}

function savePaper() {
  if (!title.value.trim()) return
  void submit(() => props.save({ ...props.draft, title: title.value.trim(), content: content.value, color: color.value, drawing: drawing.value }))
}

function archivePaper() {
  const id = props.draft.id, archive = props.archive
  if (id && archive) void submit(() => archive(id))
}
</script>

<template>
  <form class="paper-editor" :data-paper-color="color" :aria-label="color ? 'Sticky note' : 'Markdown sheet'" @submit.prevent="savePaper">
    <label>Title <input v-model="title" required maxlength="160" /></label>
    <label v-if="color">Color
      <select v-model="color">
        <option v-for="choice in noteColors" :key="choice" :value="choice">{{ choice }}</option>
      </select>
    </label>
    <label class="paper-editor-text">Text <textarea v-model="content" rows="5" /></label>
    <NoteSketch v-if="color && sketchOpen" v-model:drawing="drawing" class="paper-editor-sketch" editable :disabled="saving" />
    <div class="paper-editor-actions">
      <button v-if="color && !sketchOpen" class="paper-text-button" type="button" :disabled="saving" @click="sketchOpen = true">Draw</button>
      <button class="button button-small" type="submit" :disabled="saving || !title.trim()">Save</button>
      <button class="button button-small button-quiet" type="button" :disabled="saving" @click="emit('close')">Cancel</button>
      <button v-if="draft.id && archive" class="button button-small button-quiet" type="button" :disabled="saving" @click="archivePaper">Archive</button>
    </div>
    <p class="paper-editor-status" role="status">{{ saving ? "Saving…" : error }}</p>
  </form>
</template>

<style scoped>
.paper-editor { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); padding: var(--space-3); background: var(--panel); }
.paper-editor label { display: grid; gap: var(--space-1); min-width: 0; }
.paper-editor-text, .paper-editor-sketch, .paper-editor-actions, .paper-editor-status { grid-column: 1 / -1; }
.paper-editor-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.paper-editor-status { min-height: 1lh; margin: 0; }
</style>
