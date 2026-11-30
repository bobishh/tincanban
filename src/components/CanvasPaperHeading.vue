<script setup lang="ts">
defineProps<{ title: string; canDiscuss?: boolean; member?: boolean; grabbable?: boolean }>()
const emit = defineEmits<{ discuss: [] }>()
</script>

<template>
  <div class="canvas-paper-heading" :data-paper-grab="grabbable || undefined">
    <component :is="member ? 'h4' : 'h3'">{{ title }}</component>
    <button v-if="canDiscuss" class="canvas-paper-discuss" type="button"
      :aria-label="`Discuss ${title}`" :title="`Discuss ${title}`" @click="emit('discuss')"><span aria-hidden="true"></span></button>
  </div>
</template>

<style scoped>
.canvas-paper-heading { display: flex; align-items: center; min-width: 0; padding: var(--space-1) var(--space-2); gap: var(--space-1); }
.canvas-paper-heading[data-paper-grab] { cursor: grab; user-select: none; }
.canvas-paper-heading h3, .canvas-paper-heading h4 {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  font: 650 .75rem/1.25 system-ui, sans-serif;
}
.canvas-paper-discuss {
  appearance: none;
  display: grid;
  width: var(--control-size-compact);
  min-height: var(--control-size-compact);
  flex: none;
  place-items: center;
  padding: 0;
  border: 0;
  border-image-source: none !important;
  background: transparent;
  box-shadow: none;
  color: inherit;
}
.canvas-paper-discuss:hover { background: #1717170a; }
.canvas-paper-discuss span { width: 14px; height: 10px; border: 1.5px solid currentColor; border-radius: 3px; position: relative; }
.canvas-paper-discuss span::after { position: absolute; inset: auto auto -3px 2px; width: 4px; height: 4px; content: ""; border-inline-start: 1px solid currentColor; transform: skewY(-30deg); background: var(--paper-color, var(--panel)); }
</style>
