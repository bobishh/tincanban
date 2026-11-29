<script setup lang="ts">
import { nextTick, useTemplateRef, watch } from "vue"
import type { PaperFigure } from "../domain/cardCanvas"
import { animatePaperFold } from "../ui/cardPaperMotion"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"

const props = defineProps<{ title: string; figure?: PaperFigure; count?: number; unfolded?: boolean }>()
const emit = defineEmits<{ unfold: [] }>()
const surface = useTemplateRef<HTMLElement>("surface")
const face = () => surface.value?.firstElementChild as HTMLElement | undefined
function bounds(element: HTMLElement, surface: HTMLElement) {
  const visible = element.querySelector<HTMLElement>("[data-fold]") ?? element
  const box = visible.getBoundingClientRect()
  const origin = surface.getBoundingClientRect()
  const scale = box.width / visible.offsetWidth || 1
  return { x: (box.x - origin.x) / scale, y: (box.y - origin.y) / scale, width: visible.offsetWidth, height: visible.offsetHeight }
}

watch(() => Boolean(props.figure && props.unfolded), async (opening, _, onCleanup) => {
  const element = surface.value
  const previous = face()
  const figure = props.figure
  if (!element || !previous || !figure) return
  const before = bounds(previous, element)
  const returnFocus = element.contains(document.activeElement)
  let cancelled = false
  let stop: (() => void) | undefined
  onCleanup(() => { cancelled = true; stop?.() })
  await nextTick()
  const current = face()
  if (cancelled || !current) return
  const after = bounds(current, element)
  stop = animatePaperFold(element, current, opening ? before : after, opening ? after : before, figure, props.title, opening)
  if (opening) element.focus({ preventScroll: true })
  else if (returnFocus) current.focus({ preventScroll: true })
})
</script>

<template>
  <div ref="surface" class="canvas-paper-surface" :tabindex="figure && unfolded ? -1 : undefined">
    <CanvasPaperFigure v-if="figure && !unfolded" :title="title" :shape="figure" :count="count" @open="emit('unfold')" />
    <div v-else class="canvas-paper-face"><slot /></div>
  </div>
</template>

<style scoped>
.canvas-paper-surface { position: relative; width: fit-content; min-width: 0; max-width: 100%; outline: none; }
.canvas-paper-face { min-width: min(145px, 100%); pointer-events: auto; }
.canvas-paper-surface > :deep(.canvas-paper-figure) { pointer-events: auto; }
.canvas-paper-surface :deep(.canvas-paper-motion) { position: absolute; z-index: 1; top: 0; left: 0; perspective: 850px; transform-origin: top left; pointer-events: none; }
.canvas-paper-surface :deep(.canvas-paper-motion-panel) {
  --face-color: var(--paper-color, #f3e4bb);
  position: absolute; width: 100%; left: 0;
  background: color-mix(in srgb, var(--face-color), #574022 12%);
  border: 1px solid #5a4b312e;
  transform-origin: top;
  transform-style: preserve-3d;
}
.canvas-paper-surface :deep(.canvas-paper-motion-panel .canvas-paper-motion-panel) { background: var(--face-color); }
.canvas-paper-surface :deep(.canvas-paper-motion-label) {
  display: block;
  padding: var(--space-2) var(--space-3);
  color: #30291d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 660 .76rem/1.4 system-ui, sans-serif;
}
</style>
