<script setup lang="ts">
defineProps<{ title: string; collapsed: boolean; fold: string; busy?: boolean; reading?: boolean; canDiscuss?: boolean; count?: number }>()
const emit = defineEmits<{ toggle: []; discuss: [] }>()
</script>

<template>
  <div class="canvas-paper-heading">
    <slot name="prefix" />
    <button class="canvas-paper-toggle" type="button" :disabled="busy" :aria-expanded="!collapsed || reading"
      :aria-label="`${reading ? 'Close preview of' : collapsed ? 'Expand' : 'Collapse'} ${title}`" @click="emit('toggle')">
      <span class="canvas-paper-symbol" :data-fold="collapsed ? fold : 'open'" aria-hidden="true"></span>
      <span>{{ title }}</span>
      <small v-if="collapsed && count">{{ count }}</small>
    </button>
    <button v-if="canDiscuss && !collapsed" class="canvas-paper-discuss" type="button"
      :aria-label="`Discuss ${title}`" :title="`Discuss ${title}`" @click="emit('discuss')"><span aria-hidden="true"></span></button>
    <slot name="suffix" />
  </div>
</template>

<style scoped>
.canvas-paper-heading { display: flex; align-items: center; min-width: 0; padding: var(--space-1) var(--space-2); gap: var(--space-1); }
.canvas-paper-toggle, .canvas-paper-discuss {
  appearance: none;
  min-height: var(--control-size-compact);
  border: 0;
  border-image: none !important;
  box-shadow: none;
  background: transparent;
  color: inherit;
  font: 650 .75rem/1.25 system-ui, sans-serif;
}
.canvas-paper-toggle {
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-1);
  overflow-wrap: anywhere;
  text-align: left;
}
.canvas-paper-toggle:hover, .canvas-paper-discuss:hover { background: #1717170a; }
.canvas-paper-toggle small { font: 600 .62rem/1.2 system-ui, sans-serif; }
.canvas-paper-discuss { display: grid; width: 34px; flex: none; place-items: center; padding: 0; }
.canvas-paper-discuss span { width: 14px; height: 10px; border: 1.5px solid currentColor; border-radius: 3px; position: relative; }
.canvas-paper-discuss span::after { position: absolute; inset: auto auto -3px 2px; width: 4px; height: 4px; content: ""; border-inline-start: 1px solid currentColor; transform: skewY(-30deg); background: var(--paper-color, var(--panel)); }
.canvas-paper-symbol { display: block; width: 18px; height: 18px; flex: none; background: var(--paper-ink, var(--ink)); }
[data-fold="open"] { width: 8px; height: 5px; clip-path: polygon(0 0, 100% 0, 50% 100%); }
[data-fold="dot"] { width: 9px; height: 9px; border-radius: 50%; }
[data-fold="crane"] { clip-path: polygon(0 53%, 27% 36%, 43% 43%, 48% 0, 66% 46%, 100% 18%, 76% 64%, 62% 73%, 53% 100%, 44% 73%, 12% 66%); }
[data-fold="boat"] { clip-path: polygon(0 68%, 47% 68%, 47% 0, 82% 63%, 100% 68%, 80% 91%, 18% 91%); }
[data-fold="diamond"] { clip-path: polygon(50% 0, 100% 43%, 50% 100%, 0 43%); }
[data-fold="envelope"] { height: 13px; clip-path: polygon(0 0, 100% 0, 50% 50%, 100% 12%, 100% 100%, 0 100%, 0 12%, 50% 50%); }
[data-fold="folder"] { height: 13px; clip-path: polygon(0 4%, 42% 4%, 52% 25%, 100% 25%, 94% 100%, 0 100%); }
</style>
