<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef } from "vue"
import type { CardCanvas, CanvasPosition, PaperFigure } from "../domain/cardCanvas"
import { defaultPaperFigure, makeRoomForPaper, type CardCanvasNode, type CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperBody from "./CanvasPaperBody.vue"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"
import CanvasPaperSurface from "./CanvasPaperSurface.vue"
import { useCardCanvasCamera } from "../ui/useCardCanvasCamera"

const props = defineProps<{ nodes: CardCanvasNode[]; layout?: CardCanvas; movable?: boolean; busy?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{
  move: [position: CanvasPosition]
  discuss: [block: CardContentBlock]
}>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown; controls(): unknown }>()

const viewport = useTemplateRef<HTMLElement>("viewport")
const unfolded = shallowRef<{ root: string; member?: string }>()
const canvasBlocks = computed(() => props.nodes.map(node => ({ node, figure: figureFor(node) })))
const navigation = useCardCanvasCamera()
type PaperSize = { width: number; height: number }
const sizes = ref<Record<string, PaperSize>>({})
const openSize = shallowRef<PaperSize>()
const frontBlock = ref("")
const motionDuration = ref(360)
let drag: { pointerId: number; x: number; y: number; position: CanvasPosition; element: HTMLElement; preview?: CanvasPosition } | undefined
let dragFrame = 0

const positions = computed(() => {
  const saved = new Map(props.layout?.positions.map(position => [position.id, position]))
  const locations = new Map<string, CanvasPosition>()
  let mainY = 20, notesY = 20
  for (const node of props.nodes) {
    const height = (sizes.value[node.id]?.height ?? 100) + 20
    const separate = node.kind === "sticky" && (viewport.value?.clientWidth ?? 0) > 510
    locations.set(node.id, saved.get(node.id) ?? { id: node.id, x: separate ? 348 : 20, y: separate ? notesY : mainY })
    if (separate) notesY += height
    else mainY += height
  }
  return locations
})

const spacing = computed(() => {
  const root = unfolded.value?.root
  if (!root || !positions.value.has(root) || !openSize.value) return
  return makeRoomForPaper({ ...positions.value.get(root)!, ...openSize.value }, props.nodes.flatMap(node => {
    const size = sizes.value[node.id]
    return node.id === root || !size ? [] : [{ ...positions.value.get(node.id)!, ...size }]
  }))
})

function nodeStyle(id: string) {
  const { x, y } = positions.value.get(id)!
  const shift = spacing.value?.get(id)
  return { left: `${x}px`, top: `${y}px`, transform: shift ? `translate(${shift.x}px, ${shift.y}px)` : undefined,
    zIndex: unfolded.value?.root === id ? 2 : frontBlock.value === id ? 1 : undefined }
}

function unfold(root: string, member?: string) {
  if (unfolded.value?.root !== root) openSize.value = undefined
  unfolded.value = { root, member }
  frontBlock.value = root
}

function refold() {
  const root = unfolded.value?.root
  if (root && unfolded.value?.member && canvasBlocks.value.find(({ node }) => node.id === root)?.figure) unfolded.value = { root }
  else {
    unfolded.value = undefined
    openSize.value = undefined
  }
}

function leavePaper(event: MouseEvent) {
  if (unfolded.value && !event.composedPath().some(element =>
    element instanceof HTMLElement && element.dataset.canvasBlock === unfolded.value?.root)) {
    unfolded.value = undefined
    openSize.value = undefined
  }
}

function escapePaper(event: KeyboardEvent) {
  if (!unfolded.value) return
  event.stopPropagation()
  event.preventDefault()
  refold()
}

function figureFor(node: CardCanvasNode): PaperFigure | undefined {
  const figure = props.layout?.folds?.[node.id]
  if (figure === "full") return
  return figure ?? defaultPaperFigure(node)
}

function paperColor(node: CardCanvasNode) { return node.kind === "sticky" ? node.color : undefined }

const observed = new Map<string, HTMLElement>()
let observer: ResizeObserver | undefined
function measure(block: HTMLElement) {
  const id = block.closest<HTMLElement>("[data-canvas-block]")!.dataset.canvasBlock!
  const next = { width: block.offsetWidth, height: block.offsetHeight }
  if (unfolded.value?.root === id) {
    if (openSize.value?.width !== next.width || openSize.value.height !== next.height) openSize.value = next
  } else if (sizes.value[id]?.width !== next.width || sizes.value[id].height !== next.height) sizes.value[id] = next
}
function observe(id: string, element: unknown) {
  const paper = element instanceof HTMLElement ? element.querySelector<HTMLElement>(":scope > .canvas-paper-surface") : null
  if (observed.get(id) === paper) return
  const previous = observed.get(id)
  if (previous) observer?.unobserve(previous)
  if (!paper) { observed.delete(id); return }
  observer ??= new ResizeObserver(entries => { for (const entry of entries) measure(entry.target as HTMLElement) })
  observed.set(id, paper)
  measure(paper)
  observer.observe(paper)
}
onBeforeUnmount(() => { observer?.disconnect(); cancelMove() })

function zoom(factor: number) { if (viewport.value) navigation.zoom(factor, viewport.value) }

function pointerStart(event: PointerEvent) {
  const target = event.target as Element
  const handle = target.closest<HTMLElement>("[data-paper-grab]")
  const control = target.closest("button, a, input, select, textarea, [contenteditable]")
  const canGrab = Boolean(handle && (!control || handle === control))
  navigation.start(event, canGrab)
  if (navigation.pinching()) cancelMove()
  if (!canGrab || !event.isPrimary || event.button !== 0 || props.busy || !props.movable) return
  const element = handle!.closest<HTMLElement>("[data-canvas-block]")!
  const id = element.dataset.canvasBlock!
  const position = positions.value.get(id)!
  const offset = spacing.value?.get(id)
  drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, element,
    position: offset ? shifted(position, offset.x, offset.y) : position }
}

function movedPosition(event: PointerEvent, active: NonNullable<typeof drag>) {
  const scale = navigation.camera.value.scale
  return shifted(active.position, (event.clientX - active.x) / scale, (event.clientY - active.y) / scale)
}

function pointerMove(event: PointerEvent) {
  navigation.move(event)
  const active = drag
  if (active?.pointerId !== event.pointerId) return
  if (!active.preview) {
    if (Math.hypot(event.clientX - active.x, event.clientY - active.y) < 5) return
    viewport.value?.setPointerCapture(event.pointerId)
    navigation.suppressTap()
    active.element.dataset.dragging = "true"
  }
  active.preview = movedPosition(event, active)
  if (dragFrame) return
  dragFrame = requestAnimationFrame(() => {
    dragFrame = 0
    const { x, y } = active.preview!
    active.element.style.translate = `${x - active.position.x}px ${y - active.position.y}px`
  })
}

function pointerEnd(event: PointerEvent) {
  if (event.type === "lostpointercapture" && event.target !== viewport.value) return
  navigation.end(event)
  if (drag?.pointerId !== event.pointerId) return
  const position = event.type === "pointerup" && drag.preview ? movedPosition(event, drag) : undefined
  cancelMove()
  if (position) emit("move", position)
}

function cancelMove() {
  cancelAnimationFrame(dragFrame)
  dragFrame = 0
  if (drag?.preview) {
    drag.element.style.removeProperty("translate")
    delete drag.element.dataset.dragging
  }
  drag = undefined
}

function shifted(position: CanvasPosition, dx: number, dy: number): CanvasPosition {
  return { id: position.id, x: Math.round(position.x + dx), y: Math.round(position.y + dy) }
}

function moveKey(event: KeyboardEvent, id: string) {
  const step = event.shiftKey ? 48 : 12
  const x = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0
  const y = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0
  if (!x && !y) return
  event.preventDefault()
  frontBlock.value = id
  emit("move", shifted(positions.value.get(id)!, x, y))
}

function findBlock(event: Event) {
  const select = event.target as HTMLSelectElement
  const position = positions.value.get(select.value)
  if (select.value === "all") showAll()
  else if (position) navigation.focus(position)
  select.value = ""
}

function showAll() {
  if (!viewport.value) return
  navigation.fit([...positions.value.values()].map(position => {
    const offset = spacing.value?.get(position.id)
    const size = (unfolded.value?.root === position.id ? openSize.value : sizes.value[position.id]) ?? { width: 120, height: 80 }
    return { x: position.x + (offset?.x ?? 0), y: position.y + (offset?.y ?? 0), ...size }
  }), viewport.value)
}

defineExpose({ positions: () => [...positions.value.values()] })
</script>

<template>
  <div class="canvas-navigation">
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom out" @click="zoom(0.8)">−</button>
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom in" @click="zoom(1.25)">+</button>
    <select class="paper-toolbar-select" aria-label="Find a block" value="" @change="findBlock">
      <option value="">Find</option>
      <option value="all">All blocks</option>
      <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.title }}</option>
    </select>
    <slot name="controls" />
  </div>
  <div class="canvas-frame">
    <div ref="viewport" class="canvas-viewport" role="region" aria-label="Card canvas"
      @pointerdown="pointerStart" @pointermove="pointerMove" @pointerup="pointerEnd"
      @pointercancel="pointerEnd" @lostpointercapture="pointerEnd" @click.capture="navigation.click" @click="leavePaper"
      @keydown.esc="escapePaper" @wheel="navigation.wheel">
      <div class="canvas-world" :style="{ transform: navigation.transform.value, '--paper-motion-duration': `${motionDuration}ms` }">
        <article v-for="{ node, figure } in canvasBlocks" :key="node.id" :ref="element => observe(node.id, element)"
          class="canvas-node" :style="nodeStyle(node.id)" :data-unfolded="unfolded?.root === node.id || undefined"
          :data-paper-kind="node.kind" :data-paper-color="paperColor(node)" :data-canvas-block="node.id"
          @pointerdown="frontBlock = node.id" @focusin="frontBlock = node.id">
          <button v-if="movable" class="paper-text-button canvas-move" type="button" :aria-label="`Move ${node.title}`"
            :disabled="busy" @keydown="moveKey($event, node.id)">⠿</button>
          <CanvasPaperSurface :title="node.title" :figure="figure" :unfolded="unfolded?.root === node.id" :grabbable="movable"
            :count="node.kind === 'group' ? node.blocks.length : node.kind === 'correspondence' ? node.count : undefined" @unfold="unfold(node.id)" @motion="motionDuration = $event">
            <CanvasPaperHeading :title="node.title" :grabbable="movable" :can-discuss="canDiscuss && node.kind !== 'group' && node.kind !== 'history' && node.kind !== 'originals'"
              @discuss="node.kind !== 'group' && emit('discuss', node)" />
            <CanvasPaperBody :node="node" :can-discuss="canDiscuss" :figure-for="figureFor"
              :unfolded-member="unfolded?.root === node.id ? unfolded?.member : undefined"
              @open="unfold(node.id, $event)" @discuss="emit('discuss', $event)" @motion="motionDuration = $event">
              <template #default="{ block }"><slot :block="block" /></template>
            </CanvasPaperBody>
          </CanvasPaperSurface>
        </article>
      </div>
    </div>
  </div>
</template>

<style scoped>
.canvas-navigation { position: relative; z-index: 3; display: flex; align-items: center; gap: var(--space-1); white-space: nowrap; padding: var(--space-1) var(--space-2); }
.canvas-navigation .paper-toolbar-select { appearance: auto; width: auto; max-width: 10rem; flex: 1 1 6rem; min-width: 0; padding-inline: var(--space-2); }
@media (max-width: 600px) {
  .canvas-navigation .paper-toolbar-button { padding-inline: var(--space-2); }
}
.canvas-frame { position: relative; flex: 1; min-height: 0; font: 400 .75rem/1.5 system-ui, sans-serif; }
.canvas-viewport {
  position: relative;
  height: 100%;
  overflow: clip;
  touch-action: none;
  background-color: #ebe9e0;
  background-image: radial-gradient(#938c7c68 .75px, transparent .85px);
  background-size: 20px 20px;
  border: 1px solid #d0cab9;
  cursor: grab;
}
.canvas-viewport:active { cursor: grabbing; }
.canvas-world { position: absolute; inset: 0; transform-origin: top left; }
.canvas-node {
  position: absolute;
  width: min(310px, calc(100% - 40px));
  pointer-events: none;
  transition: transform var(--paper-motion-duration) cubic-bezier(.22,.65,.32,1);
}
.canvas-node[data-unfolded] { width: min(390px, calc(100% - 40px)); }
.canvas-node[data-dragging] { transition: none; will-change: translate; }
@media (prefers-reduced-motion: reduce) {
  .canvas-node { transition: none; }
}
.canvas-node[data-paper-kind="sticky"] { width: min(190px, calc(100% - 40px)); }
.canvas-move { position: absolute; z-index: 2; inset-inline-end: 0; inset-block-start: 0; opacity: 0; }
.canvas-move:focus-visible { opacity: 1; background: var(--panel); }
.canvas-node :deep(.canvas-paper-figure[data-paper-grab]) { cursor: grab; }
</style>
