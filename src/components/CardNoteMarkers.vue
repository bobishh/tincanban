<script setup lang="ts">
import "../styles/card-paper.css"
import type { NoteColor } from "../domain/cardPaper"

defineProps<{ colors: Array<{ color: NoteColor; count: number }> }>()
const emit = defineEmits<{ open: [] }>()
</script>

<template>
  <button class="paper-board-notes" type="button" :aria-label="`Open notes: ${colors.map(note => `${note.count} ${note.color}`).join(', ')}`"
    @click.stop="emit('open')">
    <span v-for="note in colors" :key="note.color" :data-paper-color="note.color" class="paper-note-count"><span aria-hidden="true"></span>{{ note.count }}</span>
  </button>
</template>
