<script setup lang="ts">
import "../styles/card-paper.css"
import { computed, shallowRef } from "vue"
import { MarkdownContent } from "../ui/markdownContent"
import SpatialWindow from "./SpatialWindow.vue"
import CardFields from "./CardFields.vue"
import QuickNoteForm from "./QuickNoteForm.vue"
import type { Item, FieldDefinition, Column, WorkspaceDocumentV2 } from "../domain/entitySchemas"
import type { HistoryEntry } from "../domain/historyTypes"
import CardStageStrip from "./CardStageStrip.vue"
import type { CardStageButton } from "../domain/cardStageButtons"
import ItemHistoryPanel from "./ItemHistoryPanel.vue"
import CardContentLayout from "./CardContentLayout.vue"
import { displayFieldValue } from "../domain/cardPresentation"
import { groupCardCorrespondence } from "../domain/cardCorrespondence"
import { sheetKind, stickyColor, stickyKind, type CardPaperDraft } from "../domain/cardPaper"
import { readApplicationSourceData } from "../domain/applicationSourceData"
import { isInlineNarrativeNote } from "../domain/narrative"
import type { Command } from "../domain/commandTypes"
import type { Document } from "../types"
import CardPaperEditor from "./CardPaperEditor.vue"
import CardPaperBlock from "./CardPaperBlock.vue"
import CardCorrespondence from "./CardCorrespondence.vue"
import { cardFieldBlockId } from "../domain/cardCanvasPreferences"
import { readCardCanvas, type CardCanvas } from "../domain/cardCanvas"
import type { CardContentBlock } from "../ui/cardCanvasBlocks"

const props = defineProps<{
  workspaceId?: string
  readOnly?: boolean
  itemSaving?: boolean
  item: Item
  columns: Column[]
  cardStageButtons: CardStageButton[]
  moveToColumn: (item: Item, columnId: string) => Promise<void>
  archived?: boolean
  narrative: string
  narrativeFieldId?: string
  titleFieldIds?: string[]
  subitems: Item[]
  fields: FieldDefinition[]
  documents?: Document[]
  workspaceDocument?: WorkspaceDocumentV2 | null
  focusNotes?: boolean
  execute?: (command: Command) => Promise<void>
  defaultPreview?: string[]
  discussBlock?: (itemId: string, fieldId: string) => void
  history?: HistoryEntry[]
  historyNames?: Record<string, string>
  historyLoading?: boolean
  historyError?: string
  historyNotice?: string
  historyHasMore?: boolean
  archiveError?: string
  restoreSaving?: boolean
  restoreError?: string
  restoreNotice?: string
  quickNote: string
  noteSaving?: boolean
  noteError?: string
}>()

const emit = defineEmits<{
  (e: "close"): void
  (e: "edit", item: Item): void
  (e: "addSubitem", parentItemId: string): void
  (e: "startMove", item: Item): void
  (e: "archiveItem", itemId: string): void
  (e: "restoreItem", itemId: string): void
  (e: "restoreVersion", changeHash: string): void
  (e: "loadEarlierHistory"): void
  (e: "update:quickNote", value: string): void
  (e: "saveNote"): void
  (e: "updateMarkdown", item: Item, markdown: string): void
}>()
const draft = shallowRef<CardPaperDraft>()
const canvasOpen = shallowRef(false)
const canvasAdding = shallowRef(false)
const historyOpen = shallowRef(false)
const canvasLayout = computed(() => readCardCanvas(props.item))
const intakeSources = computed(() => Object.values(props.workspaceDocument?.entities ?? {}).flatMap(entity =>
  entity.kind === "application_source" && entity.placement.parentId === props.item.id && !entity.archivedAt
    ? [readApplicationSourceData(entity.data)] : []))
const correspondence = computed(() => groupCardCorrespondence([
  { anchor: "narrative", title: "Description", text: props.narrative },
  ...props.fields.flatMap(field => {
    const value = props.item.values[field.id]
    return field.valueType === "text" && !field.archivedAt && field.id !== props.narrativeFieldId && typeof value === "string"
      ? [{ anchor: field.id, title: field.title, text: value }] : []
  }),
]))
const visibleNarrative = computed(() => correspondence.value.visibleText.get("narrative") ?? props.narrative)
const presentedItem = computed(() => {
  if (!correspondence.value.visibleText.size) return props.item
  const values = { ...props.item.values }
  for (const field of props.fields) {
    const text = correspondence.value.visibleText.get(field.id)
    if (text !== undefined) values[field.id] = text
  }
  return { ...props.item, values }
})
const documents = computed(() => (props.documents ?? []).filter(document =>
  !isInlineNarrativeNote({ ...document, content: document.content ?? null })))
const files = computed(() => documents.value.filter(document => document.kind !== sheetKind && !stickyColor(document.kind)))
const ungroupedFiles = computed(() => {
  const grouped = new Set(canvasLayout.value?.groups.flatMap(group => group.blocks))
  return files.value.filter(document => !grouped.has(`document:${document.id}`))
})

const configuredFields = computed(() => props.fields.filter(field =>
  field.id !== props.narrativeFieldId && !field.archivedAt && displayFieldValue(field, presentedItem.value.values[field.id]).trim()))
const titleFields = computed(() => configuredFields.value.filter(field => {
  const value = displayFieldValue(field, presentedItem.value.values[field.id]).trim()
  const title = props.item.title
  if (!` — ${title} — `.includes(` — ${value} — `)) return false
  if (props.titleFieldIds?.length) return props.titleFieldIds.includes(field.id)
  return field.valueType === "text" && title !== value && title.includes(" — ")
}))
const detailFields = computed(() => configuredFields.value.filter(field => !titleFields.value.includes(field)))
const sheetFields = computed(() => detailFields.value.filter(field => {
  if (field.valueType !== "text") return false
  const value = displayFieldValue(field, presentedItem.value.values[field.id])
  return value.length >= 160 || value.includes("\n") || Boolean(field.format && field.format !== "plain")
}))
const passportFields = computed(() => detailFields.value.filter(field => !sheetFields.value.includes(field)))
const previewFields = computed(() => configuredFields.value.map(field => ({ id: cardFieldBlockId(field.id), title: field.title })))
const hasCorrespondence = computed(() => Boolean(correspondence.value.messages.length || correspondence.value.deliveries || intakeSources.value.length))
const hasHistory = computed(() => Boolean(props.history?.length || props.historyHasMore || props.historyError || props.historyLoading))

const blocks = computed<CardContentBlock[]>(() => {
  const content: CardContentBlock[] = []
  if (visibleNarrative.value.trim()) content.push({ id: "description", title: "Description", kind: "description" })
  if (passportFields.value.length) content.push({ id: "fields", title: "Details", kind: "fields", count: passportFields.value.length })
  if (hasCorrespondence.value)
    content.push({ id: "correspondence", title: "Correspondence", kind: "correspondence", count: correspondence.value.messages.length })
  for (const document of documents.value) {
    const color = stickyColor(document.kind)
    content.push({ id: `document:${document.id}`, title: document.title,
      kind: color ? "sticky" : document.kind === sheetKind ? "sheet" : "file", document, color })
  }
  if (ungroupedFiles.value.length || !props.readOnly) content.push({ id: "files", title: "Files", kind: "files", count: ungroupedFiles.value.length })
  if (props.subitems.length || !props.readOnly) content.push({ id: "subitems", title: "Subitems", kind: "subitems", count: props.subitems.length })
  for (const field of sheetFields.value) content.push({ id: cardFieldBlockId(field.id), title: field.title, kind: "field", field })
  if (hasHistory.value)
    content.push({ id: "history", title: "History", kind: "history" })
  return content
})

function discussionField(block: CardContentBlock) {
  if (block.kind === "field") return block.field.id
  if (block.kind === "description") return "narrative"
  return block.id
}

async function saveContentLayout(value: CardCanvas, expected: CardCanvas | null) {
  await props.execute?.({ kind: "setCardLayout", entityId: props.item.id, value, expected })
}

function editPaper(document: Document) {
  draft.value = { id: document.id, title: document.title, content: document.content ?? "", color: stickyColor(document.kind) }
  if (canvasOpen.value) canvasAdding.value = true
}

function closePaperEditor() { draft.value = undefined; canvasAdding.value = false }

async function savePaperDraft(paper: CardPaperDraft) {
  if (paper.id) await props.execute?.({ kind: "patchDocument", documentId: paper.id, title: paper.title,
    content: paper.content, ...(paper.color && { noteColor: paper.color }) })
  else await props.execute?.({ kind: "addDocument", itemId: props.item.id, documentKind: paper.color ? stickyKind(paper.color) : sheetKind,
    title: paper.title, content: paper.content, format: "markdown" })
}

async function archivePaper(entityId: string) { await props.execute?.({ kind: "setEntityArchived", entityId, archived: true }) }

function discuss(block: CardContentBlock) { props.discussBlock?.(props.item.id, discussionField(block)) }
</script>

<template>
  <SpatialWindow v-model:maximized="canvasOpen" :full-view="{ open: 'Open full-screen canvas', close: 'Exit full-screen canvas' }" :window-id="`item:${item.id}`" :workspace-id="props.workspaceId ?? 'local'" :title="item.title" aria-label="Item overview" close-label="Dismiss" framed @close="emit('close')">
      <template #header>
      <div class="detail-head" :data-discussion-item="item.id">
        <div>
          <h2 data-discussion-field="title" :data-discussion-aliases="titleFields.map(field => field.id).join(' ') || undefined" tabindex="-1">{{ item.title }}</h2>
        </div>
        <div class="detail-head-actions">
          <button class="button button-small" type="button" :disabled="readOnly" @click="emit('edit', item)">Edit</button>
        </div>
      </div>

      </template>
    <section class="detail-dialog" :class="{ 'detail-canvas-open': canvasOpen }" :data-discussion-item="item.id">
      <div v-if="!canvasOpen" class="detail-actions-row" data-detail-actions>
        <div class="detail-stages-row" data-detail-stages>
          <CardStageStrip :item="item" :columns="columns" :buttons="cardStageButtons" :read-only="readOnly" :move="moveToColumn" />
        </div>
      </div>
      <div class="detail-layout" data-detail-layout>
        <div class="detail-primary" data-detail-primary role="region" aria-label="Item content">
          <CardContentLayout :key="item.id" :canvas-open="canvasOpen" :blocks="blocks" :layout="canvasLayout" :focus-notes="focusNotes" :preview-fields="previewFields" :default-preview="defaultPreview ?? []"
            :save="!readOnly && execute ? saveContentLayout : undefined"
            :can-discuss="Boolean(discussBlock)" @discuss="discuss" @reveal-list="canvasOpen = false">
            <template v-if="!readOnly && execute" #actions="{ inCanvas }">
              <div>
                <button v-if="inCanvas" class="paper-text-button" type="button" aria-label="Add content" :aria-pressed="canvasAdding" @click="canvasAdding = !canvasAdding">+</button>
                <div v-if="!inCanvas || canvasAdding" :class="{ 'canvas-add-panel': inCanvas }">
                  <div v-if="!draft" class="paper-create">
                    <button class="paper-text-button" type="button" @click="draft = { title: '', content: '', color: 'yellow' }">Add sticky note</button>
                    <button class="paper-text-button" type="button" @click="draft = { title: '', content: '' }">Add Markdown sheet</button>
                    <template v-if="inCanvas">
                      <slot name="documents" :files="[]" mode="add" />
                      <button class="paper-text-button" type="button" :disabled="itemSaving" @click="emit('addSubitem', item.id)">+ Add subitem</button>
                    </template>
                  </div>
                  <CardPaperEditor v-else :draft="draft" :save="savePaperDraft" :archive="archivePaper" @close="closePaperEditor" />
                </div>
              </div>
            </template>
            <template #default="{ block, compact }">
              <div v-if="block.kind === 'description'" class="detail-section" :class="{ 'canvas-detail-section': compact }" :data-discussion-field="narrativeFieldId">
                <MarkdownContent class="detail-copy reading-prose" data-discussion-field="narrative" data-discussion-text :source="visibleNarrative" :editable-tasks="!readOnly && visibleNarrative === narrative" @task-toggle="emit('updateMarkdown', item, $event)" />
              </div>
              <CardFields v-else-if="block.kind === 'fields'" :fields="passportFields" :item="presentedItem" passport />
              <component :is="compact ? 'section' : 'details'" v-else-if="block.kind === 'field'" class="card-reading-field">
                <summary v-if="!compact">{{ block.title }}</summary>
                <CardFields :fields="[block.field]" :item="presentedItem" hide-labels />
              </component>
              <CardPaperBlock v-else-if="block.kind === 'sticky' || block.kind === 'sheet'" :document="block.document" :anchor="block.id"
                :color="block.color" :compact="compact" :can-edit="!readOnly && Boolean(execute)" :can-discuss="Boolean(discussBlock)"
                @edit="editPaper(block.document)" @discuss="discuss(block)" />
              <CardCorrespondence v-else-if="block.kind === 'correspondence'" :messages="correspondence.messages"
                :deliveries="correspondence.deliveries" :sources="intakeSources" :original="correspondence.original" :compact="compact"
                :can-discuss="Boolean(discussBlock)" @discuss="discussBlock?.(item.id, $event)" />
              <section v-else-if="block.kind === 'file'" :data-discussion-field="block.id" data-discussion-text>
                <slot name="documents" :files="[block.document]" mode="single" />
                <button v-if="!compact && discussBlock" class="paper-text-button" type="button" @click="discuss(block)">Discuss file</button>
              </section>
              <section v-else-if="block.kind === 'files'" data-discussion-field="files" data-discussion-text>
                <slot name="documents" :files="ungroupedFiles" :mode="ungroupedFiles.length ? 'all' : 'add'" />
              </section>
              <component :is="compact ? 'div' : 'details'" v-else-if="block.kind === 'history'" class="card-reading-field" @toggle="historyOpen = ($event.currentTarget as HTMLDetailsElement).open">
                <summary v-if="!compact">History</summary>
                <ItemHistoryPanel v-if="compact || historyOpen" :history="history ?? []" :verified-people="historyNames" :read-only="readOnly"
                  :history-loading="historyLoading" :history-error="historyError" :history-notice="historyNotice" :history-has-more="historyHasMore"
                  :restore-saving="restoreSaving" :restore-error="restoreError" :restore-notice="restoreNotice"
                  @restore-version="emit('restoreVersion', $event)" @load-earlier-history="emit('loadEarlierHistory')" />
              </component>
              <section v-else class="detail-section detail-subsection" :class="{ 'canvas-detail-section': compact }" data-discussion-field="subitems" data-discussion-text>
                <div class="section-heading detail-section-head">
                  <h3 v-if="subitems.length && !compact">Subitems</h3>
                  <button v-if="!readOnly" class="button button-small" type="button" :disabled="itemSaving" @click="emit('addSubitem', item.id)">+ Add subitem</button>
                </div>
                <div v-if="subitems.length" class="subitem-list">
                  <div v-for="sub in subitems" :key="sub.id" class="subitem-row">
                    <span>{{ sub.title }}</span>
                    <button class="button button-small button-quiet" type="button" :aria-label="`Move ${sub.title}`" :disabled="readOnly" @click="emit('startMove', sub)">Move</button>
                  </div>
                </div>
              </section>
            </template>
          </CardContentLayout>
          <slot v-if="!canvasOpen" name="discussion" />
        </div>
      </div>

      <QuickNoteForm v-if="!canvasOpen && !readOnly" :model-value="quickNote" :saving="noteSaving" :error="noteError"
        @update:model-value="emit('update:quickNote', $event)" @save="emit('saveNote')" />
      <div v-if="!canvasOpen" class="dialog-actions dialog-actions-split">
        <button v-if="archived" class="button button-small" type="button" :disabled="readOnly" @click="emit('restoreItem', item.id)">Restore item</button>
        <button v-else class="button button-danger" type="button" :disabled="readOnly" @click="emit('archiveItem', item.id)">Archive item</button>
        <div class="dialog-action-group">
          <button class="button button-quiet" type="button" aria-label="Close detail" @click="emit('close')">Close detail</button>
        </div>
      </div>
      <p v-if="!canvasOpen && archiveError" class="form-error reading-explanation" role="alert">{{ archiveError }}</p>
    </section>
  </SpatialWindow>
</template>

<style src="../styles/design-system/reading-fonts.css"></style>
<style src="../styles/card-paper-detail.css"></style>
<style scoped>
.paper-create { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.canvas-add-panel { position: absolute; inset-block-start: 100%; inset-inline-end: var(--space-2); width: min(330px, calc(100% - var(--space-4))); max-height: 60dvh; overflow: auto; padding: var(--space-2); border: 1px solid var(--line); background: var(--panel); }
.canvas-add-panel :deep(.documents-section) { margin: 0; }
.card-reading-field { min-width: 0; }
.card-reading-field > summary { padding: var(--space-2) 0; font-weight: 650; cursor: pointer; }
.detail-canvas-open { height: 100%; padding: 0; }
.detail-canvas-open .detail-layout, .detail-canvas-open .detail-primary { display: flex; flex: 1; min-height: 0; }
.canvas-detail-section { padding: 0; }
.detail-subsection:not(.canvas-detail-section) { padding-top: var(--space-4); }
.detail-section-head { margin-bottom: var(--space-3); }
.detail-section-head h3 { margin: 0; font-size: 1rem; }
.subitem-list { display: grid; gap: var(--space-2); }
.subitem-row { padding: var(--space-2) 0; display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.detail-head { margin: 0; align-items: center; gap: var(--space-3); }
.detail-head h2 { font-size: var(--site-font-detail-heading-size, 1.5rem); margin: var(--space-1) 0 0; }
.detail-head-actions { flex-wrap: wrap; }
.detail-dialog { width: 100%; max-height: none; overflow: visible; border: 0; box-shadow: none; }
.dialog-actions { padding-right: var(--space-6); flex-shrink: 0; }
@media (max-width: 600px) {
  .detail-head h2 { font-size: var(--site-font-detail-heading-mobile-size, 1.35rem); }
}
</style>
