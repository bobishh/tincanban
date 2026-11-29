<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef } from "vue"
import type { CardCanvas, CanvasPosition, PaperFigure } from "../domain/cardCanvas"
import { makeRoomForPaper, type CardCanvasNode, type CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperBody from "./CanvasPaperBody.vue"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"
import CanvasPaperSurface from "./CanvasPaperSurface.vue"
import { useCardCanvasCamera } from "../ui/useCardCanvasCamera"

const props = defineProps<{ nodes: CardCanvasNode[]; layout?: CardCanvas; editing: boolean; busy?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{
  move: [position: CanvasPosition]
  ungroup: [id: string]
  discuss: [block: CardContentBlock]
}>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown; controls(): unknown }>()

const viewport = useTemplateRef("viewport")
const unfolded = shallowRef<{ root: string; member?: string }>()
const canvasBlocks = computed(() => props.nodes.map(node => ({ node, figure: figureFor(node) })))
const navigation = useCardCanvasCamera()
type PaperSize = { width: number; height: number }
const sizes = ref<Record<string, PaperSize>>({})
const openSize = shallowRef<PaperSize>()
const frontBlock = ref("")
const draftPosition = shallowRef<CanvasPosition>()
let drag: { pointerId: number; x: number; y: number; position: CanvasPosition } | undefined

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

function visiblePosition(id: string) {
  return draftPosition.value?.id === id ? draftPosition.value : positions.value.get(id)!
}

const spacing = computed(() => {
  const root = unfolded.value?.root
  if (!root || !positions.value.has(root) || !openSize.value) return
  return makeRoomForPaper({ ...visiblePosition(root), ...openSize.value }, props.nodes.flatMap(node => {
    const size = sizes.value[node.id]
    return node.id === root || !size ? [] : [{ ...visiblePosition(node.id), ...size }]
  }))
})

function nodeStyle(id: string) {
  const { x, y } = visiblePosition(id)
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
  if (figure) return figure
  if (node.kind === "sheet" || node.kind === "field" || node.kind === "history") return "strip"
  if (node.kind === "correspondence") return "envelope"
  if (node.kind === "group" && node.blocks.every(block => block.kind === "file" || block.kind === "sheet")) return "folder"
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
onBeforeUnmount(() => observer?.disconnect())

function zoom(factor: number) { if (viewport.value) navigation.zoom(factor, viewport.value) }

function moveStart(event: PointerEvent, id: string) {
  if (props.busy || event.button !== 0) return
  drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, position: visiblePosition(id) }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function movePointer(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return
  const { scale } = navigation.camera.value
  draftPosition.value = shifted(drag.position, (event.clientX - drag.x) / scale, (event.clientY - drag.y) / scale)
}

function moveEnd(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return
  if (event.type === "pointerup" && draftPosition.value) emit("move", draftPosition.value)
  drag = undefined
  draftPosition.value = undefined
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
  emit("move", shifted(visiblePosition(id), x, y))
}

function findBlock(event: Event) {
  const select = event.target as HTMLSelectElement
  const position = positions.value.get(select.value)
  if (position) navigation.focus(position)
  select.value = ""
}

defineExpose({ positions: () => [...positions.value.values()] })
</script>

<template>
  <div class="canvas-navigation" :class="{ 'canvas-navigation-editing': editing }">
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom out" @click="zoom(0.8)">−</button>
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom in" @click="zoom(1.25)">+</button>
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Reset view" title="Reset view" @click="navigation.reset">↺</button>
    <select class="paper-toolbar-select" aria-label="Find a block" value="" @change="findBlock">
      <option value="">Find</option>
      <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.title }}</option>
    </select>
    <slot name="controls" />
  </div>
  <div class="canvas-frame">
    <div ref="viewport" class="canvas-viewport" role="region" aria-label="Card canvas"
      @pointerdown="navigation.start" @pointermove="navigation.move" @pointerup="navigation.end"
      @pointercancel="navigation.end" @lostpointercapture="navigation.end" @click.capture="navigation.click" @click="leavePaper"
      @keydown.esc="escapePaper" @wheel="navigation.wheel">
      <div class="canvas-world" :style="{ transform: navigation.transform.value }">
        <article v-for="{ node, figure } in canvasBlocks" :key="node.id" :ref="element => observe(node.id, element)"
          class="canvas-node" :style="nodeStyle(node.id)" :data-unfolded="unfolded?.root === node.id || undefined"
          :data-paper-kind="node.kind" :data-paper-color="paperColor(node)" :data-canvas-block="node.id"
          @pointerdown="frontBlock = node.id" @focusin="frontBlock = node.id">
          <div v-if="editing" class="canvas-node-tools">
            <button class="paper-text-button canvas-move" type="button" data-canvas-move :aria-label="`Move ${node.title}`"
              :disabled="busy" @pointerdown="frontBlock = node.id; moveStart($event, node.id)" @pointermove="movePointer" @pointerup="moveEnd"
              @pointercancel="moveEnd" @lostpointercapture="moveEnd" @keydown="moveKey($event, node.id)">⠿</button>
            <button v-if="node.kind === 'group'" class="paper-text-button" type="button" :disabled="busy"
              :aria-label="`Ungroup ${node.title}`" @click="emit('ungroup', node.id)">Ungroup</button>
          </div>
          <CanvasPaperSurface :title="node.title" :figure="figure" :unfolded="unfolded?.root === node.id"
            :count="node.kind === 'group' ? node.blocks.length : node.kind === 'correspondence' ? node.count : undefined" @unfold="unfold(node.id)">
            <CanvasPaperHeading :title="node.title" :can-discuss="canDiscuss && node.kind !== 'group' && node.kind !== 'history'"
              @discuss="node.kind !== 'group' && emit('discuss', node)" />
            <CanvasPaperBody :node="node" :can-discuss="canDiscuss" :figure-for="figureFor"
              :unfolded-member="unfolded?.root === node.id ? unfolded?.member : undefined"
              @open="unfold(node.id, $event)" @discuss="emit('discuss', $event)">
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
.canvas-navigation-editing { flex-wrap: wrap; }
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
  transition: transform 360ms cubic-bezier(.22,.65,.32,1);
}
.canvas-node[data-unfolded] { width: min(390px, calc(100% - 40px)); }
@media (prefers-reduced-motion: reduce) {
  .canvas-node { transition: none; }
}
.canvas-node > :deep(.canvas-paper-surface > .canvas-paper-face) {
  background: var(--paper-color, #fffef8);
  border: 1px solid #d1cabb;
  color: #27261f;
  cursor: auto;
}
.canvas-node[data-paper-kind="sticky"] { width: min(190px, calc(100% - 40px)); }
.canvas-node[data-paper-kind="sticky"] > :deep(.canvas-paper-surface > .canvas-paper-face) { border-color: #342c251e; box-shadow: 2px 3px 0 #30291a19; }
.canvas-node-tools { display: flex; align-items: center; width: fit-content; pointer-events: auto; }
.canvas-move { cursor: move; touch-action: none; }
</style>
