<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue"
import type { PaperFigure } from "../domain/cardCanvas"
import CanvasPaperCrease from "./CanvasPaperCrease.vue"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"

const props = defineProps<{ title: string; figure?: PaperFigure; count?: number; unfolded?: boolean; grabbable?: boolean }>()
const emit = defineEmits<{ unfold: []; motion: [duration: number] }>()
const surface = useTemplateRef<HTMLElement>("surface")
const face = useTemplateRef<HTMLElement>("face")
const flat = shallowRef<{ width: number; height: number }>()
const compact = shallowRef<{ width: number; height: number }>()
const playingOpen = ref(false)
const mountedFace = ref(false)
const open = computed(() => !props.figure || !!props.unfolded)
const usesPaper = computed(() => props.figure && props.figure !== "dot")
const figureButton = () => surface.value?.querySelector<HTMLButtonElement>(":scope > .canvas-paper-figure")
const strip = () => figureButton()?.querySelector<HTMLElement>('[data-fold="strip"]')

const panels = computed(() => {
  if (props.figure !== "strip" || !compact.value?.height || !flat.value?.height) return []
  const height = flat.value.height
  const folds = Math.min(24, Math.ceil(height / compact.value.height))
  const panelHeight = Math.min(height, Math.max(compact.value.height, Math.ceil(height / folds)))
  return Array.from({ length: Math.ceil(height / panelHeight) }, (_, index) => Math.min(panelHeight, height - panelHeight * index))
})
const foldDuration = computed(() => props.figure === "strip" ? Math.min(1080, 460 + panels.value.length * 38) : 620)
const geometry = computed(() => ({
  "--paper-width": flat.value ? `${flat.value.width}px` : undefined,
  "--paper-height": flat.value ? `${flat.value.height}px` : undefined,
  "--strip-width": compact.value ? `${compact.value.width}px` : undefined,
  "--fold-duration": `${foldDuration.value}ms`,
}))

watch(face, (element, _, onCleanup) => {
  if (!element) return
  const measure = () => { if (open.value) flat.value = { width: element.offsetWidth, height: element.offsetHeight } }
  const observer = new ResizeObserver(measure)
  observer.observe(element)
  onCleanup(() => observer.disconnect())
})

watch(() => props.figure, () => {
  if (!open.value) {
    flat.value = undefined
    compact.value = undefined
    playingOpen.value = false
  }
})

watch(open, async (opening, _, onCleanup) => {
  const element = surface.value
  if (!element || !props.figure) return
  const returnFocus = element.contains(document.activeElement)
  let frame = 0
  let alive = true
  onCleanup(() => { alive = false; cancelAnimationFrame(frame) })
  if (!opening) {
    playingOpen.value = false
    await nextTick()
    if (alive && returnFocus) figureButton()?.focus({ preventScroll: true })
    return
  }
  const label = strip()
  if (label) compact.value = { width: label.offsetWidth, height: label.offsetHeight }
  mountedFace.value = true
  await nextTick()
  if (!alive || !face.value) return
  flat.value = { width: face.value.offsetWidth, height: face.value.offsetHeight }
  await nextTick()
  if (!alive) return
  element.focus({ preventScroll: true })
  if (!usesPaper.value) {
    emit("motion", 0)
    return
  }
  // Apply the resting geometry before changing the CSS transition targets.
  void element.offsetWidth
  frame = requestAnimationFrame(() => { playingOpen.value = true })
  emit("motion", matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : foldDuration.value + 110)
})
</script>

<template>
  <div ref="surface" class="canvas-paper-surface" :data-open="open || undefined" :data-figure="figure"
    :data-leaf="usesPaper ? figure : undefined" :data-playing-open="playingOpen || undefined"
    :data-strip-ready="panels.length ? true : undefined" :style="geometry" :tabindex="figure && open ? -1 : undefined">
    <div v-if="panels.length" class="paper-accordion-scene" aria-hidden="true">
      <CanvasPaperCrease :panels="panels" />
    </div>
    <CanvasPaperFigure v-if="figure" :title="title" :shape="figure" :count="count" :unfolding="playingOpen"
      :inert="open" :aria-hidden="open || undefined" :data-paper-grab="grabbable || undefined" @open="emit('unfold')" />
    <div v-if="open || mountedFace" ref="face" class="canvas-paper-face" :inert="!open">
      <div class="canvas-paper-print"><slot /></div>
    </div>
  </div>
</template>

<style scoped>
.canvas-paper-surface {
  --canvas-stock: var(--paper-color, #fffaf0);
  --canvas-paper-edge: #867b635e;
  --fold-lead: 0ms;
  position: relative; width: fit-content; min-width: 0; max-width: 100%; outline: none;
}
.canvas-paper-surface[data-playing-open] { --crease-angle: 0deg; --fold-lead: 110ms; }
.canvas-paper-face {
  position: relative; z-index: 1; min-width: min(145px, 100%); pointer-events: auto;
  background: var(--canvas-stock); border: 1px solid var(--canvas-paper-edge); border-image-source: none !important; color: #27261f; cursor: auto;
}
.canvas-paper-surface:not([data-open]) > .canvas-paper-face {
  position: absolute; inset: 0 auto auto 0; width: var(--paper-width, 100%); pointer-events: none; visibility: hidden;
}
.canvas-paper-surface[data-leaf] > .canvas-paper-face { background: transparent; border-color: transparent; }
.canvas-paper-surface[data-leaf] .canvas-paper-print {
  opacity: 0; transition: opacity 95ms linear;
}
.canvas-paper-surface[data-leaf][data-playing-open] .canvas-paper-print {
  opacity: 1; transition-delay: calc(var(--fold-duration) + var(--fold-lead) - 25ms);
}
.canvas-paper-surface > :deep(.canvas-paper-figure) { pointer-events: auto; }
.canvas-paper-surface[data-open] > :deep(.canvas-paper-figure) { position: absolute; inset: 0 auto auto 0; pointer-events: none; }
.canvas-paper-surface[data-figure="dot"][data-open] > :deep(.canvas-paper-figure) { visibility: hidden; }
.canvas-paper-surface[data-strip-ready] > :deep(.canvas-paper-figure .paper-strip) { background: transparent; box-shadow: none; }
.canvas-paper-surface[data-strip-ready] > :deep(.canvas-paper-figure .paper-strip)::before,
.canvas-paper-surface[data-strip-ready] > :deep(.canvas-paper-figure .paper-strip)::after { content: none; }
.canvas-paper-surface[data-playing-open] > :deep(.canvas-paper-figure .paper-ink) { opacity: 0; transition-delay: 0ms; }
.canvas-paper-surface:not([data-playing-open]) > :deep(.canvas-paper-figure .paper-ink) { transition-delay: var(--fold-duration); }
.paper-accordion-scene {
  position: absolute; inset: 0 auto auto 0; width: var(--strip-width); pointer-events: none;
  perspective: 900px; perspective-origin: left top;
  transition: width var(--fold-duration) cubic-bezier(.36,.03,.24,1) var(--fold-lead);
}
.canvas-paper-surface[data-playing-open] .paper-accordion-scene { width: var(--paper-width); }
@media (prefers-reduced-motion: reduce) {
  .canvas-paper-surface .canvas-paper-print, .paper-accordion-scene,
  .canvas-paper-surface > :deep(.canvas-paper-figure .paper-ink) { transition: none !important; }
}
</style>
