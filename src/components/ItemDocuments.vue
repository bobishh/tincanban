<script setup lang="ts">
import { attachmentTextPreview } from "../attachmentTextPreview"
import { MarkdownContent } from "../ui/markdownContent"
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef } from "vue"
import type { FileReference } from "../domain/entitySchemas"
import { attachmentMediaType, attachmentName, attachmentSize, isBlobReference } from "../domain/filePresentation"
import type { Document, DocumentInput } from "../types"
import { isInlineNarrativeNote } from "../domain/narrative"
import DialogWindow from "./DialogWindow.vue"
import { attachmentCoveragePresentation, type AttachmentCoverageStatus } from "./attachmentCoveragePresentation"

type DocumentDraft = Omit<DocumentInput, "itemId">

const props = defineProps<{
  documents: Document[]
  mode?: "all" | "add" | "single"
  workspaceId?: string
  attachmentCoverage?: Record<string, AttachmentCoverageStatus[]>
  readOnly?: boolean
  readFile?: (file: FileReference) => Promise<Uint8Array | undefined>
  storeFile?: (file: File) => Promise<FileReference>
  downloadUrl?: (document: Document) => string
  save: (document: DocumentDraft) => Promise<void>
  update: (documentId: string, content: string) => Promise<void>
}>()

const title = ref("")
const file = shallowRef<File | null>(null)
const fileInput = useTemplateRef<HTMLInputElement>("attachment-input")
const titleInput = useTemplateRef<HTMLInputElement>("attachment-title")
const saving = ref(false)
const error = ref("")
const preview = ref<Document | null>(null)
const previewText = ref("")
const previewUrl = ref("")
const previewError = ref("")
const previewSaving = ref(false)
const previewStatus = ref("")
const previewTruncated = ref(false)
let previewRequest = 0
const inlinePreview = computed(() => props.mode === "single")
const visibleDocuments = computed(() => props.mode === "add" ? [] : props.documents.filter(document => !isInlineNarrativeNote({ ...document, content: document.content ?? null, documentKind: document.kind })))

function coverageFor(document: Document) {
  return attachmentCoveragePresentation(props.attachmentCoverage, props.workspaceId, document.file)
}

async function attach() {
  const trimmedTitle = title.value.trim()
  const selected = file.value
  if (!trimmedTitle || !selected || saving.value || props.readOnly) return
  const save = props.save
  saving.value = true
  error.value = ""
  try {
    if (!props.storeFile) throw new Error("File attachments are unavailable.")
    const reference = await props.storeFile(selected)
    await save({
      kind: "attachment",
      title: trimmedTitle,
      format: attachmentMediaType(reference) === "application/pdf" ? "pdf" : "file",
      file: reference,
    })
    resetForm()
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    saving.value = false
  }
}

async function selectFile() {
  const input = fileInput.value
  const selected = input?.files?.[0]
  if (!input || !selected || saving.value) return
  input.value = ""
  if (!file.value || title.value === file.value.name) title.value = selected.name
  file.value = selected
  error.value = ""
  await nextTick()
  titleInput.value?.focus()
}

function resetForm() {
  title.value = ""
  file.value = null
  error.value = ""
}

function togglePreview(document: Document) {
  if (inlinePreview.value && preview.value?.id === document.id) closePreview()
  else void openPreview(document)
}

async function openPreview(document: Document) {
  closePreview()
  const request = ++previewRequest
  preview.value = document
  previewError.value = ""
  previewStatus.value = ""
  if (document.content !== undefined) {
    previewText.value = document.content
    return
  }
  if (!document.file) {
    previewError.value = document.localPath
      ? "This local path cannot be opened by the browser. Attach the file again."
      : "No preview content is attached."
    return
  }
  previewStatus.value = "Loading preview…"
  try {
    const bytes = await readDocumentFile(document.file)
    if (request !== previewRequest) return
    if (!bytes) {
      previewError.value = "File is not available on this device."
      return
    }
    const mediaType = attachmentMediaType(document.file)
    if (isText(mediaType) || isMarkdown(document)) {
      const decoded = attachmentTextPreview(bytes)
      previewText.value = decoded.text
      previewTruncated.value = decoded.truncated
    } else if (isEmbeddable(mediaType)) {
      previewUrl.value = URL.createObjectURL(blobFrom(bytes, mediaType))
    } else {
      previewError.value = "This file type has no inline preview. Download it to open it."
    }
  } catch (caught) {
    if (request === previewRequest) previewError.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    if (request === previewRequest) previewStatus.value = ""
  }
}

function closePreview() {
  previewRequest += 1
  previewTruncated.value = false
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  preview.value = null
  previewText.value = ""
  previewUrl.value = ""
  previewError.value = ""
  previewStatus.value = ""
}

async function updatePreviewMarkdown(markdown: string) {
  if (!preview.value?.content || previewSaving.value) return
  const previous = previewText.value
  previewText.value = markdown
  previewSaving.value = true
  previewError.value = ""
  previewStatus.value = "Saving checklist…"
  try {
    await props.update(preview.value.id, markdown)
    preview.value = { ...preview.value, content: markdown }
    previewStatus.value = "Checklist saved"
  } catch (caught) {
    previewText.value = previous
    previewStatus.value = ""
    previewError.value = `Checklist not saved: ${caught instanceof Error ? caught.message : String(caught)}`
  } finally {
    previewSaving.value = false
  }
}

async function download(document: Document) {
  if (!document.file) return
  error.value = ""
  try {
    const bytes = await readDocumentFile(document.file)
    if (!bytes) {
      error.value = "File is not available on this device."
      return
    }
    const url = URL.createObjectURL(blobFrom(bytes, attachmentMediaType(document.file)))
    const link = window.document.createElement("a")
    link.href = url
    link.download = attachmentName(document.file)
    window.document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  }
}

function fileDescription(document: Document): string {
  if (!document.file) return document.format
  const size = attachmentSize(document.file)
  return `${attachmentName(document.file)}${size === undefined ? "" : ` · ${formatBytes(size)}`}`
}

async function readDocumentFile(reference: FileReference): Promise<Uint8Array | undefined> {
  return props.readFile?.(reference)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function isMarkdown(document: Document): boolean {
  return document.format === "markdown" || Boolean(document.file && (
    attachmentMediaType(document.file) === "text/markdown" ||
    /\.(md|markdown)$/i.test(attachmentName(document.file))
  ))
}

function isText(mediaType: string): boolean {
  return mediaType.startsWith("text/") || mediaType === "application/json"
}

function isEmbeddable(mediaType: string): boolean {
  return mediaType.startsWith("image/") || mediaType === "application/pdf"
}

function blobFrom(bytes: Uint8Array, type: string): Blob {
  const data = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  return new Blob([data], { type })
}

onBeforeUnmount(closePreview)
</script>

<template>
  <section class="detail-section documents-section">
    <div v-if="mode !== 'single'" class="section-heading">
      <div v-if="mode !== 'add'">
        <span class="detail-label">Attached documents</span>
        <h3>{{ visibleDocuments.length ? `${visibleDocuments.length} attached` : "Nothing attached" }}</h3>
      </div>
      <template v-if="!readOnly">
        <button class="button button-small" type="button" :disabled="saving" @click="fileInput?.click()">
          {{ file ? "Change file" : "+ File" }}
        </button>
        <input ref="attachment-input" type="file" hidden @change="selectFile" />
      </template>
    </div>

    <form v-if="file && !readOnly" class="document-form" aria-label="Attach document" @submit.prevent="attach">
      <p class="attachment-filename">{{ file.name }}</p>
      <label>
        <span>Title</span>
        <input ref="attachment-title" v-model="title" required :disabled="saving" />
      </label>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="attachment-actions">
        <button class="button button-primary" type="submit" :disabled="saving">
          {{ saving ? "Attaching…" : "Attach" }}
        </button>
        <button class="button button-quiet" type="button" :disabled="saving" @click="resetForm">Cancel</button>
      </div>
    </form>

    <p v-else-if="error" class="form-error" role="alert">{{ error }}</p>
    <div
      v-for="document in visibleDocuments"
      :key="document.id"
      class="document-row"
      role="group"
      :aria-label="document.title" :data-discussion-field="`document:${document.id}`" data-discussion-text tabindex="-1"
    >
      <span class="document-icon">{{ document.file ? "FILE" : "NOTE" }}</span>
      <div>
        <strong>{{ document.title }}</strong>
        <span>{{ fileDescription(document) }}</span>
        <span v-if="isBlobReference(document.file) && attachmentCoverage" class="attachment-coverage" role="status" aria-label="Encrypted attachment coverage">
          {{ coverageFor(document).label }}
          <small v-if="coverageFor(document).error">{{ coverageFor(document).error }}</small>
        </span>
      </div>
      <div class="document-actions">
        <button class="button button-small button-quiet" type="button" :aria-pressed="inlinePreview ? preview?.id === document.id : undefined" @click="togglePreview(document)">Preview</button>
        <a v-if="downloadUrl && document.file" class="button button-small" :href="downloadUrl(document)" :download="attachmentName(document.file)" :aria-label="`Download ${document.title}`">Download</a>
        <button v-else-if="isBlobReference(document.file)" class="button button-small" type="button" @click="download(document)">Download</button>
      </div>
    </div>

    <component v-if="preview" :is="inlinePreview ? 'div' : DialogWindow"
      v-bind="inlinePreview ? {} : { windowId: `document-preview:${preview.id}`, workspaceId: workspaceId ?? 'local', title: 'Document preview' }" @close="closePreview">
      <section :class="inlinePreview ? 'document-preview-inline' : 'dialog dialog-window-content document-preview-dialog'"
        :aria-label="inlinePreview ? `Preview ${preview.title}` : undefined">
        <div v-if="!inlinePreview" class="detail-head">
          <div>
            <span class="eyebrow">Preview</span>
            <h2>{{ preview.title }}</h2>
          </div>
        </div>
        <p v-if="previewError" class="document-preview-message">{{ previewError }}</p>
        <p v-if="previewTruncated" class="document-preview-message">Showing the beginning of this file. Download to read the full text.</p>
        <p v-if="previewStatus" class="document-preview-message" role="status">{{ previewStatus }}</p>
        <iframe
          v-if="preview.content !== undefined && preview.format === 'html'"
          class="document-preview-frame"
          title="HTML document preview"
          sandbox=""
          :srcdoc="previewText"
        ></iframe>
        <MarkdownContent v-else-if="previewText && isMarkdown(preview)" class="document-preview-markdown" :source="previewText" :editable-tasks="!readOnly && preview.content !== undefined && !previewSaving" @task-toggle="updatePreviewMarkdown" />
        <pre v-else-if="previewText" class="document-preview-text">{{ previewText }}</pre>
        <img
          v-else-if="previewUrl && preview.file && attachmentMediaType(preview.file).startsWith('image/')"
          class="document-preview-image"
          :src="previewUrl"
          :alt="preview.title"
        />
        <iframe v-else-if="previewUrl" class="document-preview-frame" title="File preview" :src="previewUrl"></iframe>
      </section>
    </component>
  </section>
</template>

<style scoped>
.document-form { display: grid; gap: var(--space-2); }
.attachment-filename { margin: 0; overflow-wrap: anywhere; }
.attachment-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.attachment-coverage { display: block; font-size: .82em; opacity: .78; }
.attachment-coverage small { display: block; }
.document-preview-inline { min-width: 0; }
.document-preview-inline .document-preview-text,
.document-preview-inline .document-preview-frame,
.document-preview-inline .document-preview-image { margin-block-start: var(--space-2); }
.document-preview-inline .document-preview-frame { min-height: 210px; }
.document-preview-inline .document-preview-image { max-height: 260px; }
</style>
