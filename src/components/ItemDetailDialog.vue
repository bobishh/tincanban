<script setup lang="ts">
import "../styles/card-paper.css"
import { computed, nextTick, shallowRef, useId, useTemplateRef, watch } from "vue"
import { MarkdownContent } from "../ui/markdownContent"
import SpatialWindow from "./SpatialWindow.vue"
import CardFields from "./CardFields.vue"
import CardStageStrip from "./CardStageStrip.vue"
import QuickNoteForm from "./QuickNoteForm.vue"
import type { Board, Column, Item, FieldDefinition, WorkspaceDocumentV2 } from "../domain/entitySchemas"
import type { HistoryEntry } from "../domain/historyTypes"
import ItemHistoryPanel from "./ItemHistoryPanel.vue"
import CardContentLayout from "./CardContentLayout.vue"
import { displayFieldValue } from "../domain/cardPresentation"
import { groupCardCorrespondence } from "../domain/cardCorrespondence"
import { readStickyNote, sheetKind, stickyColor, stickyKind, writeStickyNote, type CardPaperDraft } from "../domain/cardPaper"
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
  board?: Board | null
  columns?: Column[]
  moveToColumn?: (item: Item, columnId: string) => Promise<void>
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
  discussBlock?: (itemId: string, fieldId: string) => void
  readHistory?: () => HistoryEntry[]
  currentHistoryLoading?: boolean
  currentHistoryError?: string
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
  (e: "historyVisibility", open: boolean): void
  (e: "update:quickNote", value: string): void
  (e: "saveNote"): void
  (e: "updateMarkdown", item: Item, markdown: string): void
}>()
const draft = shallowRef<CardPaperDraft>()
const canvasOpen = shallowRef(false)
const cardTabs = [["overview", "Overview"], ["materials", "Materials"], ["history", "History"]] as const
type CardTab = (typeof cardTabs)[number][0]
const activeTab = shallowRef<CardTab>("overview")
const listView = shallowRef<Exclude<CardTab, "history">>("overview")
const tabId = useId()
const cardPanel = useTemplateRef<HTMLElement>("cardPanel")
const tabs = computed(() => props.readHistory ? cardTabs : cardTabs.slice(0, 2))

watch([() => props.item.id, () => props.workspaceId], () => showTab("overview"))
watch(activeTab, () => {
  const viewport = cardPanel.value?.closest<HTMLElement>(".scroll-frame-viewport")
  if (viewport) viewport.scrollTop = 0
}, { flush: "post" })

function showTab(tab: CardTab) {
  activeTab.value = tab
  emit("historyVisibility", tab === "history")
  if (tab !== "history") listView.value = tab
  canvasOpen.value = false
}

function navigateTabs(event: KeyboardEvent) {
  const index = tabs.value.findIndex(([id]) => id === activeTab.value)
  const length = tabs.value.length
  const next = event.key === "ArrowRight" ? (index + 1) % length
    : event.key === "ArrowLeft" ? (index + length - 1) % length
      : event.key === "Home" ? 0 : event.key === "End" ? length - 1 : -1
  if (next === -1) return
  const tab = tabs.value[next][0]
  event.preventDefault()
  showTab(tab)
  document.getElementById(`${tabId}-${tab}`)?.focus()
}

async function openCanvasHistory() {
  showTab("history")
  await nextTick()
  document.getElementById(`${tabId}-history`)?.focus()
}

function setCanvasOpen(open: boolean) {
  if (open && activeTab.value === "history") showTab("overview")
  canvasOpen.value = open
}
const canvasAdding = shallowRef(false)
const referencedField = shallowRef<string>()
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
const hasCorrespondence = computed(() => Boolean(correspondence.value.messages.length || correspondence.value.deliveries || intakeSources.value.length))
const originalSources = computed(() => canvasOpen.value ? correspondence.value.original
  : correspondence.value.original.filter(source => source.anchor === referencedField.value))
const hasLongDescription = computed(() => visibleNarrative.value.length > 420 || visibleNarrative.value.split("\n", 7).length > 6)
const groupedBlocks = computed(() => new Set(canvasLayout.value?.groups.flatMap(group => group.blocks)))

const blocks = computed<CardContentBlock[]>(() => {
  const content: CardContentBlock[] = []
  if (visibleNarrative.value.trim()) content.push({ id: "description", title: "Description", kind: "description", overview: !hasLongDescription.value })
  if (passportFields.value.length) content.push({ id: "fields", title: "Details", kind: "fields", count: passportFields.value.length, overview: true })
  if (hasCorrespondence.value)
    content.push({ id: "correspondence", title: "Correspondence", kind: "correspondence", count: correspondence.value.messages.length })
  if (originalSources.value.length) content.push({ id: "originals", title: "Original sources", kind: "originals" })
  for (const document of documents.value) {
    const color = stickyColor(document.kind)
    content.push({ id: `document:${document.id}`, title: document.title,
      kind: color ? "sticky" : document.kind === sheetKind ? "sheet" : "file", document, color })
  }
  if (ungroupedFiles.value.length) content.push({ id: "files", title: "Files", kind: "files", count: ungroupedFiles.value.length })
  if (props.subitems.length) content.push({ id: "subitems", title: "Subitems", kind: "subitems", count: props.subitems.length })
  for (const field of sheetFields.value) content.push({ id: cardFieldBlockId(field.id), title: field.title, kind: "field", field })
  return content
})

function discussionField(block: CardContentBlock) {
  if (block.kind === "field") return block.field.id
  if (block.kind === "description") return "narrative"
  return block.id
}

const saveContentLayout = computed(() => {
  const { execute, item, readOnly } = props
  if (readOnly || !execute) return
  const entityId = item.id
  return (value: CardCanvas, expected: CardCanvas | null) => execute({ kind: "setCardLayout", entityId, value, expected })
})

function editPaper(document: Document) {
  const color = stickyColor(document.kind)
  const content = document.content ?? ""
  draft.value = { id: document.id, title: document.title, color, ...(color ? readStickyNote(content) : { content }) }
  if (canvasOpen.value) canvasAdding.value = true
}

function closePaperEditor() { draft.value = undefined; canvasAdding.value = false }

async function savePaperDraft(paper: CardPaperDraft) {
  const content = paper.color ? writeStickyNote(paper.content, paper.drawing) : paper.content
  if (paper.id) await props.execute?.({ kind: "patchDocument", documentId: paper.id, title: paper.title,
    content, ...(paper.color && { noteColor: paper.color }) })
  else await props.execute?.({ kind: "addDocument", itemId: props.item.id, documentKind: paper.color ? stickyKind(paper.color) : sheetKind,
    title: paper.title, content, format: "markdown" })
}

async function archivePaper(entityId: string) { await props.execute?.({ kind: "setEntityArchived", entityId, archived: true }) }

function revealList(fieldId?: string) {
  referencedField.value = fieldId
  const description = fieldId === "narrative" || (fieldId !== undefined && fieldId === props.narrativeFieldId)
  const fields = fieldId === "fields" || passportFields.value.some(field => field.id === fieldId)
  const title = fieldId === "title" || titleFields.value.some(field => field.id === fieldId)
  const inOverview = title || !correspondence.value.original.some(source => source.anchor === fieldId) && (
    description && !hasLongDescription.value && !groupedBlocks.value.has("description") ||
    fields && !groupedBlocks.value.has("fields")
  )
  showTab(inOverview ? "overview" : "materials")
}

function discuss(block: CardContentBlock) { props.discussBlock?.(props.item.id, discussionField(block)) }
</script>

<template>
  <SpatialWindow :maximized="canvasOpen" @update:maximized="setCanvasOpen" :full-view="{ open: 'Open full-screen canvas', close: 'Exit full-screen canvas' }" :window-id="`item:${item.id}`" :workspace-id="props.workspaceId ?? 'local'" :title="item.title" aria-label="Item overview" close-label="Dismiss" framed @close="emit('close')">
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
    <template #toolbar>
      <div class="card-toolbar" :class="{ 'card-toolbar-canvas': canvasOpen }">
        <nav v-show="!canvasOpen" class="card-tabs" role="tablist" aria-label="Card views" @keydown="navigateTabs">
          <button v-for="[tab, label] in tabs" :id="`${tabId}-${tab}`" :key="tab" class="paper-text-button"
            type="button" role="tab" :aria-selected="activeTab === tab" :tabindex="activeTab === tab ? 0 : -1"
            :aria-controls="`${tabId}-${tab === 'history' ? 'history-panel' : 'content'}`" @click="showTab(tab)">{{ label }}</button>
        </nav>
        <CardStageStrip v-if="columns && moveToColumn" v-show="activeTab !== 'history'" :key="`${workspaceId}:${item.id}`"
          :item="item" :board="board ?? null" :columns="columns" :move="moveToColumn" :read-only="readOnly" />
        <button v-if="canvasOpen && readHistory" class="paper-text-button canvas-history-button" type="button" @click="openCanvasHistory">History</button>
      </div>
    </template>
    <section v-show="activeTab !== 'history'" :id="`${tabId}-content`" ref="cardPanel"
      role="tabpanel" :aria-labelledby="`${tabId}-${listView}`" class="detail-dialog" :class="{ 'detail-canvas-open': canvasOpen }" :data-discussion-item="item.id">
      <div class="detail-layout" data-detail-layout>
        <div class="detail-primary" data-detail-primary role="region" aria-label="Item content">
          <button v-if="!canvasOpen && listView === 'overview' && (hasLongDescription || groupedBlocks.has('description')) && visibleNarrative"
            class="paper-text-button card-description-link" type="button" @click="showTab('materials')">Read description</button>
          <CardContentLayout :key="item.id" :canvas-open="canvasOpen" :list-view="listView" :blocks="blocks" :layout="canvasLayout" :focus-notes="focusNotes"
            :save="saveContentLayout"
            :can-discuss="Boolean(discussBlock)" @discuss="discuss" @reveal-list="revealList">
            <template v-if="!readOnly && execute" #actions="{ inCanvas }">
              <div>
                <button v-if="inCanvas" class="paper-text-button" type="button" aria-label="Add content" :aria-pressed="canvasAdding" @click="canvasAdding = !canvasAdding">+</button>
                <div v-if="!inCanvas || canvasAdding" :class="{ 'canvas-add-panel': inCanvas }">
                  <div v-if="!draft" class="paper-create">
                    <button class="paper-text-button" type="button" @click="draft = { title: '', content: '', color: 'yellow' }">Add sticky note</button>
                    <button class="paper-text-button" type="button" @click="draft = { title: '', content: '' }">Add Markdown sheet</button>
                    <slot v-if="inCanvas || !ungroupedFiles.length" name="documents" :files="[]" mode="add" />
                    <button v-if="inCanvas || !subitems.length" class="paper-text-button" type="button" :disabled="itemSaving" @click="emit('addSubitem', item.id)">+ Add subitem</button>
                    <QuickNoteForm v-if="inCanvas" :model-value="quickNote" :saving="noteSaving" :error="noteError"
                      @update:model-value="emit('update:quickNote', $event)" @save="emit('saveNote')" />
                  </div>
                  <CardPaperEditor v-else :draft="draft" :save="savePaperDraft" :archive="archivePaper" @close="closePaperEditor" />
                </div>
              </div>
            </template>
            <template #default="{ block, compact }">
              <div v-if="block.kind === 'description'" class="detail-section" :class="{ 'canvas-detail-section': compact }" :data-discussion-field="narrativeFieldId">
                <h3 v-if="!compact && listView === 'materials'">Description</h3>
                <MarkdownContent class="detail-copy reading-prose" data-discussion-field="narrative" data-discussion-text :source="visibleNarrative" :editable-tasks="!readOnly && visibleNarrative === narrative" @task-toggle="emit('updateMarkdown', item, $event)" />
              </div>
              <CardFields v-else-if="block.kind === 'fields'" :fields="passportFields" :item="presentedItem" passport />
              <section v-else-if="block.kind === 'field'" class="card-reading-field">
                <h3 v-if="!compact">{{ block.title }}</h3>
                <CardFields :fields="[block.field]" :item="presentedItem" hide-labels />
              </section>
              <CardPaperBlock v-else-if="block.kind === 'sticky' || block.kind === 'sheet'" :document="block.document" :anchor="block.id"
                :color="block.color" :compact="compact" :can-edit="!readOnly && Boolean(execute)" :can-discuss="Boolean(discussBlock)"
                @edit="editPaper(block.document)" @discuss="discuss(block)" />
              <CardCorrespondence v-else-if="block.kind === 'correspondence'" :messages="correspondence.messages"
                :deliveries="correspondence.deliveries" :sources="intakeSources" :compact="compact"
                :can-discuss="Boolean(discussBlock)" @discuss="discussBlock?.(item.id, $event)" />
              <section v-else-if="block.kind === 'originals'" class="card-originals">
                <section v-for="source in originalSources" :key="source.anchor">
                  <h4>{{ source.title }}</h4>
                  <MarkdownContent class="reading-prose" :data-discussion-field="source.anchor" data-discussion-text tabindex="-1" :source="source.text" />
                </section>
              </section>
              <section v-else-if="block.kind === 'file'" :data-discussion-field="block.id" data-discussion-text>
                <slot name="documents" :files="[block.document]" mode="single" />
                <button v-if="!compact && discussBlock" class="paper-text-button" type="button" @click="discuss(block)">Discuss file</button>
              </section>
              <section v-else-if="block.kind === 'files'" data-discussion-field="files" data-discussion-text>
                <slot name="documents" :files="ungroupedFiles" mode="all" />
              </section>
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

      <QuickNoteForm v-if="!canvasOpen && listView === 'overview' && !readOnly" :model-value="quickNote" :saving="noteSaving" :error="noteError"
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
    <section v-if="readHistory" v-show="activeTab === 'history'" class="detail-history" :id="`${tabId}-history-panel`"
      role="tabpanel" :aria-labelledby="`${tabId}-history`">
      <ItemHistoryPanel v-if="activeTab === 'history'" :history="readHistory()" :verified-people="historyNames" :read-only="readOnly"
        :current-history-loading="currentHistoryLoading" :current-history-error="currentHistoryError"
        :history-loading="historyLoading" :history-error="historyError" :history-notice="historyNotice" :history-has-more="historyHasMore"
        :restore-saving="restoreSaving" :restore-error="restoreError" :restore-notice="restoreNotice"
        @restore-version="emit('restoreVersion', $event)" @load-earlier-history="emit('loadEarlierHistory')" />
    </section>
  </SpatialWindow>
</template>

<style src="../styles/design-system/reading-fonts.css"></style>
<style src="../styles/card-paper-detail.css"></style>
<style scoped>
.card-toolbar { flex: none; min-width: 0; padding-inline: var(--space-2); }
.card-toolbar-canvas { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); }
.canvas-history-button { grid-column: 2; align-self: start; margin-block-start: var(--space-1); min-height: var(--icon-size); }
.detail-history { width: min(100%, 74ch); font-family: var(--site-font-sans), sans-serif; }
.card-tabs { display: flex; gap: var(--space-2); border-block-end: 1px solid var(--soft); }
.card-tabs button { min-height: var(--icon-size); padding-inline: var(--space-3); border-block-end: 2px solid transparent; }
.card-tabs button[aria-selected="true"] { border-block-end-color: var(--ink); }
.card-description-link { justify-self: start; text-decoration: underline; text-underline-offset: .2em; }
.paper-create { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.canvas-add-panel { position: absolute; inset-block-start: 100%; inset-inline-end: var(--space-2); width: min(330px, calc(100% - var(--space-4))); max-height: 60dvh; overflow: auto; padding: var(--space-2); border: 1px solid var(--line); background: var(--panel); }
.paper-create :deep(.documents-section) { margin: 0; }
.card-reading-field, .card-originals { min-width: 0; }
.card-originals > section + section { border-block-start: 1px solid var(--soft); margin-block-start: var(--space-3); }
.card-originals h4 { margin: var(--space-2) 0; font: 650 .75rem/1.3 system-ui, sans-serif; }
.card-reading-field > h3 { margin: 0 0 var(--space-2); font: 650 .85rem/1.3 system-ui, sans-serif; }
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
