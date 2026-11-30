<script setup lang="ts">
import { nextTick, useTemplateRef, watch } from "vue"
import type { PaperFigure } from "../domain/cardCanvas"
import { animatePaperFold } from "../ui/cardPaperMotion"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"

const props = defineProps<{ title: string; figure?: PaperFigure; count?: number; unfolded?: boolean; grabbable?: boolean }>()
const emit = defineEmits<{ unfold: []; motion: [duration: number] }>()
const surface = useTemplateRef<HTMLElement>("surface")
const face = () => surface.value?.firstElementChild as HTMLElement | undefined
function bounds(element: HTMLElement, surface: HTMLElement) {
  const visible = element.querySelector<HTMLElement>("[data-fold]") ?? element
  const box = visible.getBoundingClientRect()
  const origin = surface.getBoundingClientRect()
  const scale = origin.width / surface.offsetWidth || 1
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
  const motion = animatePaperFold(element, current, opening ? before : after, opening ? after : before, figure, props.title, opening)
  stop = motion?.stop
  emit("motion", motion?.duration ?? 0)
  if (opening) element.focus({ preventScroll: true })
  else if (returnFocus) current.focus({ preventScroll: true })
})
</script>

<template>
  <div ref="surface" class="canvas-paper-surface" :tabindex="figure && unfolded ? -1 : undefined">
    <CanvasPaperFigure v-if="figure && !unfolded" :title="title" :shape="figure" :count="count"
      :data-paper-grab="grabbable || undefined" @open="emit('unfold')" />
    <div v-else class="canvas-paper-face"><slot /></div>
  </div>
</template>

<style scoped>
.canvas-paper-surface { position: relative; width: fit-content; min-width: 0; max-width: 100%; outline: none; }
.canvas-paper-face { min-width: min(145px, 100%); pointer-events: auto; }
.canvas-paper-surface > :deep(.canvas-paper-figure) { pointer-events: auto; }
.canvas-paper-surface :deep(.canvas-paper-motion) { position: absolute; z-index: 1; top: 0; left: 0; perspective: 900px; perspective-origin: left top; pointer-events: none; }
.canvas-paper-surface :deep(.canvas-paper-motion-stage) { position: absolute; inset: 0 auto auto 0; opacity: 0; transform-style: preserve-3d; }
.canvas-paper-surface :deep(.canvas-paper-motion-panel) {
  --face-color: var(--paper-color, #f3e4bb);
  position: absolute; left: 0; top: 0;
  background: linear-gradient(155deg, #fff8, #5137190d), var(--face-color);
  border: 1px solid #5a4b312e;
  box-shadow: 0 2px 3px #382a1b20;
}
.canvas-paper-surface :deep(.canvas-paper-motion-flap) { transform-origin: top center; }
.canvas-paper-surface :deep(.canvas-paper-motion-flap[data-axis="width"]) { transform-origin: left center; }
.canvas-paper-surface :deep(.canvas-paper-motion-silhouette) { position: absolute; inset: 0 auto auto 0; transform-style: preserve-3d; }
.canvas-paper-surface :deep(.canvas-paper-motion-facet) { position: absolute; inset: 0; background: color-mix(in srgb, var(--paper-color, #f3e4bb), #514b38 25%); }
.canvas-paper-surface :deep(.canvas-paper-motion-facet:nth-child(2)) { background: color-mix(in srgb, var(--paper-color, #f3e4bb), #fffdf6 30%); }
.canvas-paper-surface :deep(.canvas-paper-motion-facet:nth-child(4)) { background: color-mix(in srgb, var(--paper-color, #f3e4bb), #514b38 13%); }
.canvas-paper-surface :deep(.canvas-paper-motion-label) {
  display: block;
  padding-inline: var(--space-3);
  align-content: center;
  height: 100%;
  color: #30291d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 660 .76rem/1.4 system-ui, sans-serif;
}
</style>
