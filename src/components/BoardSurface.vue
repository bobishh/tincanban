<script setup lang="ts" generic="ItemType extends import('../domain/entitySchemas').Item, ColumnType extends { id: string; title: string; collapsible?: boolean; archive?: true; items: ItemType[] }">
import { defineAsyncComponent, ref, type Component } from "vue"
import BoardColumns from "./BoardColumns.vue"
import type { NoteColor } from "../domain/cardPaper"
import { isFieldFiltered, type BoardFilters } from "../filters"
import BoardItemCard from "./BoardItemCard.vue"

type CardPresentation = {
  notes: string
  previewDescription?: string
  noteColors?: Array<{ color: NoteColor; count: number }>
  searchQuery?: string
  searchMatchIndex?: number
  summaryFields?: Array<{ id: string; title: string; value: string }>
  fields: Array<{ id: string; title: string; value: string }>
  hasFilters?: boolean
  showFields?: boolean
  discussion?: { count: number; messageId?: string }
  moved: boolean
  ageLevel?: string
  ageLabel?: string
}

const props = withDefaults(defineProps<{
  columns: ColumnType[]
  archiveItems?: ItemType[] | null
  itemsForColumn: (column: ColumnType) => ItemType[]
  columnColor: (id: string) => string | undefined
  columnStatus: (id: string) => string | null
  isColumnCollapsed: (column: ColumnType) => boolean
  hasFilters: boolean
  filters: BoardFilters
  entityName: string
  boardTitle?: string
  canEditItems?: boolean
  isEditingBoard?: boolean
  movedColumnId?: string | null
  cardPresentation: (item: ItemType, column: ColumnType) => CardPresentation
  onElement?: (element: HTMLElement | null) => void
}>(), { canEditItems: false, isEditingBoard: false, movedColumnId: null })

const emit = defineEmits<{
  toggleColumn: [column: ColumnType]
  editColumn: [column: ColumnType]
  open: [item: ItemType, event: MouseEvent]
  select: [item: ItemType]
  discuss: [itemId: string]
  notes: [item: ItemType]
  taskToggle: [item: ItemType, markdown: string]
  scroll: [event: Event]
}>()
const BoardPan = defineAsyncComponent<Component>(() => import("./BoardPan.vue"))
const boardElement = ref<HTMLElement | null>(null)

function previewFor(item: ItemType, column: ColumnType): CardPresentation {
  const presentation = props.cardPresentation(item, column)
  if (!props.hasFilters) return presentation
  const isVisible = (field: { id: string }) => !isFieldFiltered(props.filters, field.id)
  return {
    ...presentation,
    fields: presentation.fields.filter(isVisible),
    summaryFields: presentation.summaryFields?.filter(isVisible),
  }
}
</script>

<template>
  <section :ref="element => { boardElement = element as HTMLElement | null; onElement?.(boardElement) }"
    class="board" :class="{ 'board-editing': isEditingBoard, 'board-filtered': hasFilters, 'board-single-column': archiveItems || columns.length === 1 }"
    tabindex="0" :aria-label="boardTitle ?? 'Board'" @scroll="emit('scroll', $event)">
    <BoardPan :board="boardElement" />
    <BoardColumns :visible-columns="columns" :items-for-column="itemsForColumn" :column-color="columnColor" :column-status="columnStatus"
      :is-column-collapsed="isColumnCollapsed" :has-filters="hasFilters" :entity-name="entityName" :is-editing-board="isEditingBoard"
      :moved-column-id="movedColumnId" @toggle-column="emit('toggleColumn', $event)" @edit-column="emit('editColumn', $event)">
      <template #before-item="slotProps"><slot name="before-item" v-bind="slotProps" /></template>
      <template #card="{ item, column }">
        <BoardItemCard :item="item" :can-edit-items="canEditItems" :has-filters="hasFilters" v-bind="previewFor(item, column)"
          @open="(value, event) => emit('open', value as ItemType, event)" @select="emit('select', $event as ItemType)"
          @discuss="emit('discuss', $event)" @notes="emit('notes', item)" @task-toggle="(value, markdown) => emit('taskToggle', value as ItemType, markdown)" />
      </template>
      <template #add-item="slotProps"><slot name="add-item" v-bind="slotProps" /></template>
    </BoardColumns>
    <section v-if="archiveItems" class="column column-archived" aria-label="Archive">
      <div class="card-stack">
        <header class="column-header"><h2>Archive</h2></header>
        <button v-for="item in archiveItems" :key="item.id" class="button" type="button" :aria-label="`Open ${item.title}`" @click="emit('select', item)">{{ item.title }}</button>
        <p v-if="!archiveItems.length" class="empty-column">No archived cards match.</p>
      </div>
    </section>
    <slot v-else name="empty" />
  </section>
</template>
