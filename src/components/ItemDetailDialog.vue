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
import ItemHistoryControl from "./ItemHistoryControl.vue"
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
  field.id !== props.narrativeFieldId && !field.archivedAt && displayFieldValue(field, presentedItem.value.values[field.id])))
const sheetFields = computed(() => configuredFields.value.filter(field => {
  if (field.valueType !== "text") return false
  const value = displayFieldValue(field, presentedItem.value.values[field.id])
  return value.length >= 160 || value.includes("\n") || Boolean(field.format && field.format !== "plain")
}))
const passportFields = computed(() => configuredFields.value.filter(field => !sheetFields.value.includes(field)))
const groupedFields = computed(() => new Set(canvasLayout.value?.groups.flatMap(group => group.blocks)))
const listFields = computed(() => props.fields.filter(field => !groupedFields.value.has(cardFieldBlockId(field.id))))
const previewFields = computed(() => configuredFields.value.map(field => ({ id: cardFieldBlockId(field.id), title: field.title })))

const blocks = computed<CardContentBlock[]>(() => {
  const content: CardContentBlock[] = []
  if (visibleNarrative.value) content.push({ id: "description", title: "Description", kind: "description" })
  if (configuredFields.value.length) content.push({ id: "fields", title: "Details", kind: "fields", count: passportFields.value.length })
  for (const field of sheetFields.value) content.push({ id: cardFieldBlockId(field.id), title: field.title, kind: "field", field })
  for (const document of documents.value) {
    const color = stickyColor(document.kind)
    content.push({ id: `document:${document.id}`, title: document.title,
      kind: color ? "sticky" : document.kind === sheetKind ? "sheet" : "file", document, color })
  }
  if (correspondence.value.messages.length || correspondence.value.deliveries || intakeSources.value.length)
    content.push({ id: "correspondence", title: "Correspondence", kind: "correspondence", count: correspondence.value.messages.length })
  content.push({ id: "files", title: "Files", kind: "files" }, { id: "subitems", title: "Subitems", kind: "subitems" })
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
}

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
  <SpatialWindow :window-id="`item:${item.id}`" :workspace-id="props.workspaceId ?? 'local'" :title="item.title" aria-label="Item overview" close-label="Dismiss" framed @close="emit('close')">
      <template #header>
      <div class="detail-head" :data-discussion-item="item.id">
        <div>
          <h2 data-discussion-field="title">{{ item.title }}</h2>
        </div>
        <div class="detail-head-actions">
          <button class="button button-small" type="button" :disabled="readOnly" @click="emit('edit', item)">Edit</button>
          <ItemHistoryControl v-if="history !== undefined" :item-id="item.id" :item-title="item.title" :workspace-id="workspaceId ?? 'local'" :history="history" :verified-people="historyNames" :read-only="readOnly"
            :history-loading="historyLoading" :history-error="historyError" :history-notice="historyNotice" :history-has-more="historyHasMore"
            :restore-saving="restoreSaving" :restore-error="restoreError" :restore-notice="restoreNotice"
            @restore-version="emit('restoreVersion', $event)" @load-earlier-history="emit('loadEarlierHistory')" />
        </div>
      </div>

      </template>
    <section class="detail-dialog" :data-discussion-item="item.id">
      <div class="detail-actions-row" data-detail-actions>
        <div class="detail-stages-row" data-detail-stages>
          <CardStageStrip :item="item" :columns="columns" :buttons="cardStageButtons" :read-only="readOnly" :move="moveToColumn" />
        </div>
        <QuickNoteForm
          :model-value="quickNote"
          :saving="noteSaving"
          :error="noteError"
          :read-only="readOnly"
          @update:model-value="emit('update:quickNote', $event)"
          @save="emit('saveNote')"
        />
      </div>
      <div class="detail-layout" data-detail-layout>
        <div class="detail-primary" data-detail-primary role="region" aria-label="Item content">
          <CardContentLayout :key="item.id" :blocks="blocks" :layout="canvasLayout" :focus-notes="focusNotes" :preview-fields="previewFields" :default-preview="defaultPreview ?? []"
            :save="!readOnly && execute ? saveContentLayout : undefined"
            :can-discuss="Boolean(discussBlock)" @discuss="discuss">
            <template v-if="!readOnly && execute" #actions>
              <div v-if="!draft" class="paper-create">
                <button class="paper-text-button" type="button" @click="draft = { title: '', content: '', color: 'yellow' }">Add sticky note</button>
                <button class="paper-text-button" type="button" @click="draft = { title: '', content: '' }">Add Markdown sheet</button>
              </div>
              <CardPaperEditor v-else :draft="draft" :save="savePaperDraft" :archive="archivePaper" @close="draft = undefined" />
            </template>
            <template #default="{ block, compact }">
              <div v-if="block.kind === 'description'" class="detail-section" :class="{ 'canvas-detail-section': compact }" :data-discussion-field="narrativeFieldId">
                <div v-if="!compact" class="detail-block-heading">
                  <span class="detail-label">Description</span>
                  <button v-if="discussBlock" class="button button-small button-quiet" type="button" aria-label="Discuss Description" @click="discuss(block)">Discuss</button>
                </div>
                <MarkdownContent class="detail-copy reading-prose" data-discussion-field="narrative" data-discussion-text :source="visibleNarrative" :editable-tasks="!readOnly && visibleNarrative === narrative" @task-toggle="emit('updateMarkdown', item, $event)" />
              </div>
              <section v-else-if="block.kind === 'fields' || block.kind === 'field'" class="detail-section detail-configured-fields"
                :class="{ 'canvas-detail-section': compact }" aria-label="Configured fields">
                <span v-if="block.kind === 'fields' && !compact" class="detail-label">Details</span>
                <CardFields :fields="block.kind === 'field' ? [block.field] : compact ? passportFields : listFields" :item="presentedItem" :compact="compact" :passport="compact && block.kind === 'fields'"
                  :discuss="!compact && discussBlock ? fieldId => discussBlock?.(item.id, fieldId) : undefined" />
              </section>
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
                <slot name="documents" :files="ungroupedFiles" :mode="compact ? 'add' : 'all'" />
                <button v-if="!compact && discussBlock" class="button button-small button-quiet" type="button" aria-label="Discuss Files" @click="discuss(block)">Discuss files</button>
              </section>
              <section v-else class="detail-section detail-subsection" :class="{ 'canvas-detail-section': compact }" data-discussion-field="subitems" data-discussion-text>
                <div class="section-heading detail-section-head">
                  <div>
                    <span v-if="!compact" class="detail-label">Subitems</span>
                    <h3>{{ subitems.length ? `${subitems.length} subitems` : "No subitems" }}</h3>
                  </div>
                  <button class="button button-small" type="button" :disabled="readOnly || itemSaving" @click="emit('addSubitem', item.id)">+ Add subitem</button>
                </div>
                <div v-if="subitems.length" class="subitem-list">
                  <div v-for="sub in subitems" :key="sub.id" class="subitem-row">
                    <span>{{ sub.title }}</span>
                    <button class="button button-small button-quiet" type="button" :aria-label="`Move ${sub.title}`" :disabled="readOnly" @click="emit('startMove', sub)">Move</button>
                  </div>
                </div>
                <button v-if="!compact && discussBlock" class="button button-small button-quiet" type="button" aria-label="Discuss Subitems" @click="discuss(block)">Discuss subitems</button>
              </section>
            </template>
          </CardContentLayout>
          <slot name="discussion" />
        </div>
      </div>

      <div class="dialog-actions dialog-actions-split">
        <button v-if="archived" class="button button-small" type="button" :disabled="readOnly" @click="emit('restoreItem', item.id)">Restore item</button>
        <button v-else class="button button-danger" type="button" :disabled="readOnly" @click="emit('archiveItem', item.id)">Archive item</button>
        <div class="dialog-action-group">
          <button class="button button-quiet" type="button" aria-label="Close detail" @click="emit('close')">Close detail</button>
        </div>
      </div>
      <p v-if="archiveError" class="form-error reading-explanation" role="alert">{{ archiveError }}</p>
    </section>
  </SpatialWindow>
</template>

<style src="../styles/design-system/reading-fonts.css"></style>
<style src="../styles/card-paper-detail.css"></style>
<style scoped>
.paper-create { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.detail-block-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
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
