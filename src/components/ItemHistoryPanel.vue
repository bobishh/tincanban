<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue"
import type { HistoryEntry } from "../domain/historyTypes"
import { historyActionLabel, historyAuthorLabel } from "./historyPresentation"
import CopyableCode from "./CopyableCode.vue"
import type { ItemHistoryProps } from "./itemHistoryProps"
const props = withDefaults(defineProps<ItemHistoryProps>(), { verifiedPeople: () => ({}) })
const emit = defineEmits<{ restoreVersion: [hash: string]; loadEarlierHistory: [] }>()
const inspectedHash = ref<string>()
const inspected = computed(() => props.history.find(entry => entry.hash === inspectedHash.value))
const panel = useTemplateRef<HTMLElement>("panel")

async function inspect(hash: string) {
  inspectedHash.value = hash
  await nextTick()
  panel.value?.querySelector<HTMLButtonElement>(".history-back")?.focus()
}

async function backToHistory() {
  const hash = inspectedHash.value
  inspectedHash.value = undefined
  await nextTick()
  if (hash) panel.value?.querySelector<HTMLButtonElement>(`[data-inspect-change="${CSS.escape(hash)}"]`)?.focus()
}

const technicalDetails = (entry: HistoryEntry) => [
  { label: "Change hash", value: entry.hash },
  { label: "Operation", value: entry.action },
  { label: "Actor", value: entry.actor },
  ...(entry.personId ? [{ label: "Person ID", value: entry.personId }] : []),
  ...(entry.deviceId ? [{ label: "Device ID", value: entry.deviceId }] : []),
  ...entry.entityIds.map((value, index) => ({ label: `Entity ID ${index + 1}`, value })),
  ...(entry.message ? [{ label: "Original change metadata", value: entry.message }] : []),
  ...(entry.archive ? [
    { label: "Archive source ID", value: entry.archive.sourceId },
    { label: "Archive baseline ID", value: entry.archive.baselineId },
    { label: "Archive epoch", value: String(entry.archive.historyEpoch) },
    { label: "Archive observation", value: entry.archive.observation },
  ] : []),
]
</script>
<template>
  <section ref="panel" class="item-history-panel" aria-label="Item history">
    <template v-if="inspected">
      <button class="button button-small button-quiet history-back" type="button" @click="backToHistory">Back to history</button>
      <h3>{{ historyActionLabel(inspected.action) }}</h3>
      <div class="history-technical">
        <div v-for="detail in technicalDetails(inspected)" :key="detail.label">
          <span>{{ detail.label }}</span>
          <CopyableCode :value="detail.value" :label="detail.label" />
        </div>
      </div>
    </template>
    <template v-else>
      <h3>{{ history.length ? `${history.length} change${history.length === 1 ? '' : 's'}` : "History" }}</h3>
      <p v-if="currentHistoryLoading" role="status" class="dialog-copy reading-explanation">Reading current history…</p>
      <p v-else-if="currentHistoryError" role="alert" class="form-error reading-explanation">{{ currentHistoryError }}</p>
      <p v-else-if="!history.length" class="dialog-copy reading-explanation">No recorded history</p>
      <div v-if="history.length" class="item-history-list">
        <div v-for="(entry, index) in history" :key="entry.hash" class="item-history-entry">
          <div class="item-history-head">
            <strong>{{ historyActionLabel(entry.action) }}</strong>
            <time class="item-history-time" :datetime="new Date(entry.time * 1000).toJSON() ?? undefined">
              {{ new Date(entry.time * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) }}
            </time>
          </div>
          <div class="item-history-author">
            Author: <span>{{ historyAuthorLabel(entry, entry.personId ? props.verifiedPeople[entry.personId] : undefined) }}</span>
            <span v-if="entry.archive && entry.archive.observation !== 'admitted'"> · {{ entry.archive.observation }} archive</span>
          </div>
          <div class="item-history-actions">
            <button v-if="entry.archive || index < history.length - 1" class="button button-small button-quiet" type="button"
              :disabled="readOnly || restoreSaving || historyLoading" @click="emit('restoreVersion', entry.hash)">Restore this version</button>
            <button class="paper-text-button" type="button" :data-inspect-change="entry.hash" @click="inspect(entry.hash)">Inspect change</button>
          </div>
        </div>
      </div>
      <button v-if="historyHasMore !== false" class="button button-small button-quiet" type="button"
        :disabled="historyLoading || restoreSaving" @click="emit('loadEarlierHistory')">
        {{ historyLoading ? 'Reading earlier history…' : historyError ? 'Retry earlier history' : 'Load earlier history' }}
      </button>
    </template>
    <p v-if="historyLoading" role="status" class="dialog-copy reading-explanation">Reading archived versions…</p>
    <p v-else-if="historyNotice" role="status" class="dialog-copy reading-explanation">{{ historyNotice }}</p>
    <p v-if="historyError" role="alert" class="form-error reading-explanation">{{ historyError }}</p>
    <p v-if="restoreSaving" role="status" class="dialog-copy reading-explanation">Restoring version…</p>
    <p v-else-if="restoreNotice" role="status" class="dialog-copy reading-explanation">{{ restoreNotice }}</p>
    <p v-if="restoreError" role="alert" class="form-error reading-explanation">{{ restoreError }}</p>
  </section>
</template>

<style scoped>
.item-history-panel { display: grid; gap: var(--space-3); min-width: 0; }
.item-history-panel > .button { justify-self: start; }
.item-history-panel h3 { margin: 0; font-size: 1rem; }
.item-history-list { display: grid; gap: var(--space-3); min-width: 0; }
.item-history-entry { display: grid; justify-items: start; min-width: 0; gap: var(--space-1); padding: var(--space-2) 0; border-block-start: 1px solid var(--soft); font-size: .875rem; }
.item-history-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-1); }
.item-history-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.item-history-time, .item-history-author { color: var(--muted); }
.item-history-author, .history-technical { font-family: var(--site-font-reading); font-size: var(--site-font-secondary-size, 14px); line-height: var(--site-font-reading-line, 1.65); }
.history-technical { min-width: 0; width: 100%; }
</style>
