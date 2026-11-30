<script setup lang="ts">
import { computed } from "vue"
import type { Document } from "../types"
import { readStickyNote, type NoteColor } from "../domain/cardPaper"
import { MarkdownContent } from "../ui/markdownContent"
import NoteSketch from "./NoteSketch.vue"

const props = defineProps<{ document: Document; anchor: string; color?: NoteColor; compact?: boolean; canEdit?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{ edit: []; discuss: [] }>()
const note = computed(() => {
  const content = props.document.content ?? ""
  return props.color ? readStickyNote(content) : { content, drawing: [] }
})
</script>

<template>
  <section class="paper-block" :data-paper-color="color">
    <h3 v-if="!compact" tabindex="-1">
      <span v-if="color" class="paper-note-swatch" aria-hidden="true"></span>
      <span>{{ document.title }}</span>
    </h3>
    <div class="paper-block-body" :data-discussion-field="anchor" data-discussion-text tabindex="-1">
      <MarkdownContent v-if="note.content" class="reading-prose" :source="note.content" />
      <NoteSketch v-if="note.drawing.length" :drawing="note.drawing" />
    </div>
    <div v-if="canEdit || (!compact && canDiscuss)" class="paper-block-actions">
      <button v-if="canEdit" class="paper-text-button" type="button" :aria-label="`Edit ${document.title}`" @click="emit('edit')">Edit</button>
      <button v-if="!compact && canDiscuss" class="paper-text-button" type="button" :aria-label="`Discuss ${document.title}`" @click="emit('discuss')">Discuss</button>
    </div>
  </section>
</template>

<style scoped>
.paper-block { min-width: 0; background: var(--paper-color, transparent); color: var(--ink); }
.paper-block h3 { margin: 0; padding: var(--space-2); font: 650 .85rem/1.3 system-ui, sans-serif; overflow-wrap: anywhere; }
.paper-note-swatch { display: inline-block; width: .62em; height: .62em; margin-inline: .25em; background: var(--paper-ink); border-radius: 50%; }
.paper-block-body { min-width: 0; padding: 0 var(--space-2); }
.paper-block-actions { display: flex; gap: var(--space-2); padding-inline: var(--space-2); }
</style>
