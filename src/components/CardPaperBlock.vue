<script setup lang="ts">
import type { Document } from "../types"
import type { NoteColor } from "../domain/cardPaper"
import { MarkdownContent } from "../ui/markdownContent"

defineProps<{ document: Document; anchor: string; color?: NoteColor; compact?: boolean; canEdit?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{ edit: []; discuss: [] }>()
</script>

<template>
  <component :is="compact ? 'section' : 'details'" class="paper-block" :data-paper-color="color">
    <summary v-if="!compact">
      <span v-if="color" class="paper-note-swatch" aria-hidden="true"></span>
      <span>{{ document.title }}</span>
    </summary>
    <div class="paper-block-body" :data-discussion-field="anchor" data-discussion-text tabindex="-1">
      <MarkdownContent v-if="document.content" class="reading-prose" :source="document.content" />
    </div>
    <div v-if="canEdit || (!compact && canDiscuss)" class="paper-block-actions">
      <button v-if="canEdit" class="paper-text-button" type="button" :aria-label="`Edit ${document.title}`" @click="emit('edit')">Edit</button>
      <button v-if="!compact && canDiscuss" class="paper-text-button" type="button" :aria-label="`Discuss ${document.title}`" @click="emit('discuss')">Discuss</button>
    </div>
  </component>
</template>

<style scoped>
.paper-block { min-width: 0; background: var(--paper-color, transparent); color: var(--ink); }
.paper-block summary { font-family: system-ui, sans-serif; padding: var(--space-2); cursor: pointer; font-weight: 650; overflow-wrap: anywhere; }
.paper-note-swatch { display: inline-block; width: .62em; height: .62em; margin-inline: .25em; background: var(--paper-ink); border-radius: 50%; }
.paper-block-body { min-width: 0; padding: 0 var(--space-2); }
.paper-block-actions { display: flex; gap: var(--space-2); padding-inline: var(--space-2); }
</style>
