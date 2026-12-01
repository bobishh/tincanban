<script setup lang="ts">
import { computed, ref, useTemplateRef, watchPostEffect } from "vue"
import type { Board, Column, Item } from "../domain/entitySchemas"
import { isArchiveColumn } from "../domain/archiveColumn"
import { cardStageButtons } from "../domain/cardStageButtons"
import { isItemArchived } from "../domain/itemLifecycle"

const props = defineProps<{
  item: Item
  board: Board | null
  columns: Column[]
  readOnly?: boolean
  move: (item: Item, columnId: string) => Promise<void>
}>()

const strip = useTemplateRef<HTMLElement>("strip")
const pendingMoves = ref(0)
const error = ref("")
let selectionVersion = 0

const archiveColumnId = computed(() => props.columns.find(column => isArchiveColumn(column, props.board ?? undefined))?.id)
const activeColumnId = computed(() => isItemArchived(props.item) ? archiveColumnId.value : props.item.placement.parentId)
const buttons = computed(() => {
  const columns = new Map(props.columns.map(column => [column.id, column]))
  const shortcuts = cardStageButtons(props.board, props.columns)
  for (const id of [activeColumnId.value, archiveColumnId.value]) {
    if (id && columns.has(id) && !shortcuts.some(button => button.columnId === id)) shortcuts.push({ columnId: id })
  }
  return shortcuts.flatMap(button => {
    const column = columns.get(button.columnId)
    return column ? [{ id: column.id, title: button.label || column.title }] : []
  })
})

watchPostEffect(() => {
  const element = strip.value
  const active = element?.querySelector<HTMLButtonElement>(`[data-stage-id="${CSS.escape(activeColumnId.value ?? "")}"]`)
  if (!element || !active) return
  const stage = active.getBoundingClientRect()
  const viewport = element.getBoundingClientRect()
  if (stage.left < viewport.left) element.scrollLeft += stage.left - viewport.left
  if (stage.right > viewport.right) element.scrollLeft += stage.right - viewport.right
})

async function selectColumn(columnId: string) {
  if (props.readOnly || activeColumnId.value === columnId) return
  const version = ++selectionVersion
  pendingMoves.value += 1
  error.value = ""
  try {
    await props.move(props.item, columnId)
  } catch (cause) {
    if (version === selectionVersion) error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    pendingMoves.value -= 1
  }
}
</script>

<template>
  <div v-if="buttons.length" class="card-stages" role="group" aria-label="Move card to column">
    <div ref="strip" class="card-stage-strip">
      <button v-for="button in buttons" :key="button.id" type="button" class="button button-small"
        :class="{ 'button-primary': activeColumnId === button.id }"
        :data-stage-id="button.id" :aria-pressed="activeColumnId === button.id" :disabled="readOnly"
        @click="selectColumn(button.id)">{{ button.title }}</button>
    </div>
    <div v-if="!readOnly" class="card-stage-feedback">
      <p v-if="error" role="alert" class="form-error">Move failed: {{ error }}</p>
      <p v-else-if="pendingMoves" role="status">Saving…</p>
    </div>
  </div>
</template>

<style scoped>
.card-stages { min-width: 0; }
.card-stage-strip { display: flex; gap: var(--space-2); overflow-x: auto; padding: var(--space-1); }
.card-stage-strip button { flex: none; white-space: nowrap; min-height: var(--icon-size); }
.card-stage-feedback { min-height: 1.25rem; padding-inline: var(--space-1); }
.card-stage-feedback p { margin: 0; font-size: .8rem; }
</style>
