<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef } from "vue"
import type { CardCanvas, CanvasPosition, PaperFigure } from "../domain/cardCanvas"
import type { CardCanvasNode, CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperBody from "./CanvasPaperBody.vue"
import CanvasPaperFigure from "./CanvasPaperFigure.vue"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"
import { useCardCanvasCamera } from "../ui/useCardCanvasCamera"

const props = defineProps<{ nodes: CardCanvasNode[]; layout?: CardCanvas; editing: boolean; busy?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{
  move: [position: CanvasPosition]
  ungroup: [id: string]
  discuss: [block: CardContentBlock]
}>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown }>()

const viewport = useTemplateRef("viewport")
const readingClose = useTemplateRef<HTMLButtonElement>("readingClose")
const peek = ref("")
const peekNode = computed(() => props.nodes.flatMap(node => node.kind === "group" ? [node, ...node.blocks] : [node]).find(node => node.id === peek.value))
const canvasBlocks = computed(() => props.nodes.map(node => ({ node, figure: figureFor(node) })))
let opener: HTMLElement | null = null
const navigation = useCardCanvasCamera()
const heights = ref<Record<string, number>>({})
const frontBlock = ref("")
const draftPosition = shallowRef<CanvasPosition>()
let drag: { pointerId: number; x: number; y: number; position: CanvasPosition } | undefined

const positions = computed(() => {
  const saved = new Map(props.layout?.positions.map(position => [position.id, position]))
  const locations = new Map<string, CanvasPosition>()
  let mainY = 20, notesY = 20
  for (const node of props.nodes) {
    const height = (heights.value[node.id] ?? 100) + 20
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

function nodeStyle(id: string) {
  const { x, y } = visiblePosition(id)
  return { left: `${x}px`, top: `${y}px`, zIndex: frontBlock.value === id ? 1 : undefined }
}

async function openPaper(id: string) {
  if (!peek.value) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  peek.value = id
  await nextTick()
  readingClose.value?.focus({ preventScroll: true })
}

function closePaper() {
  peek.value = ""
  opener?.focus({ preventScroll: true })
}

function figureFor(node: CardCanvasNode): PaperFigure | undefined {
  const figure = props.layout?.folds?.[node.id]
  if (figure === "dot" || node.kind === "sticky" || node.kind === "sheet") return figure
  if (node.kind === "correspondence") return "envelope"
  if (node.kind === "group" && node.blocks.every(block => block.kind === "file" || block.kind === "sheet")) return "folder"
}

function paperColor(node: CardCanvasNode) { return node.kind === "sticky" ? node.color : undefined }

const observed = new Map<string, HTMLElement>()
let observer: ResizeObserver | undefined
function observe(id: string, element: unknown) {
  if (observed.get(id) === element) return
  const previous = observed.get(id)
  if (previous) observer?.unobserve(previous)
  if (!(element instanceof HTMLElement)) { observed.delete(id); return }
  observer ??= new ResizeObserver(entries => {
    for (const entry of entries) {
      const block = entry.target as HTMLElement
      const blockId = block.dataset.canvasBlock!
      if (heights.value[blockId] !== block.offsetHeight) heights.value[blockId] = block.offsetHeight
    }
  })
  observed.set(id, element)
  heights.value[id] = element.offsetHeight
  observer.observe(element)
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
  <div class="canvas-navigation">
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom out" @click="zoom(0.8)">−</button>
    <button class="paper-text-button paper-toolbar-button" type="button" aria-label="Zoom in" @click="zoom(1.25)">+</button>
    <button class="paper-text-button paper-toolbar-button" type="button" @click="navigation.reset">Reset view</button>
    <select class="paper-toolbar-select" aria-label="Find a block" value="" @change="findBlock">
      <option value="">Find a block</option>
      <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.title }}</option>
    </select>
  </div>
  <div class="canvas-frame">
    <div ref="viewport" class="canvas-viewport" role="region" aria-label="Card canvas"
      @pointerdown="navigation.start" @pointermove="navigation.move" @pointerup="navigation.end"
      @pointercancel="navigation.end" @lostpointercapture="navigation.end" @click.capture="navigation.click" @wheel="navigation.wheel">
      <div class="canvas-world" :style="{ transform: navigation.transform.value }">
        <article v-for="{ node, figure } in canvasBlocks" :key="node.id" :ref="element => observe(node.id, element)"
          class="canvas-node" :class="{ 'canvas-node-figure': figure }" :style="nodeStyle(node.id)"
          :data-paper-kind="node.kind" :data-paper-color="paperColor(node)" :data-canvas-block="node.id"
          @pointerdown="frontBlock = node.id" @focusin="frontBlock = node.id">
          <div class="canvas-node-head">
            <button v-if="editing" class="paper-text-button canvas-move" type="button" data-canvas-move :aria-label="`Move ${node.title}`"
              :disabled="busy" @pointerdown="frontBlock = node.id; moveStart($event, node.id)" @pointermove="movePointer" @pointerup="moveEnd"
              @pointercancel="moveEnd" @lostpointercapture="moveEnd" @keydown="moveKey($event, node.id)">⠿</button>
            <CanvasPaperFigure v-if="figure" :title="node.title" :shape="figure"
              :count="node.kind === 'group' ? node.blocks.length : node.kind === 'correspondence' ? node.count : undefined" @open="openPaper(node.id)" />
            <CanvasPaperHeading v-else :title="node.title" :can-discuss="canDiscuss && node.kind !== 'group'"
              @discuss="node.kind !== 'group' && emit('discuss', node)" />
            <button v-if="editing && node.kind === 'group'" class="paper-text-button" type="button" :disabled="busy"
              :aria-label="`Ungroup ${node.title}`" @click="emit('ungroup', node.id)">Ungroup</button>
          </div>
          <CanvasPaperBody v-if="!figure" :node="node" :can-discuss="canDiscuss" :figure-for="figureFor" @open="openPaper" @discuss="emit('discuss', $event)">
            <template #default="{ block }"><slot :block="block" /></template>
          </CanvasPaperBody>
        </article>
      </div>
    </div>
    <section v-if="peekNode" class="canvas-reading" :data-paper-color="paperColor(peekNode)" :aria-label="peekNode.title" @keydown.esc.stop="closePaper">
      <header>
        <strong>{{ peekNode.title }}</strong>
        <button v-if="canDiscuss && peekNode.kind !== 'group'" class="paper-text-button" type="button" @click="emit('discuss', peekNode)">Discuss</button>
        <button ref="readingClose" class="paper-text-button" type="button" aria-label="Close paper preview" @click="closePaper">Close</button>
      </header>
      <CanvasPaperBody :node="peekNode" :can-discuss="canDiscuss" :figure-for="figureFor" @open="openPaper" @discuss="emit('discuss', $event)">
        <template #default="{ block }"><slot :block="block" /></template>
      </CanvasPaperBody>
    </section>
  </div>
</template>

<style scoped>
.canvas-navigation { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.canvas-navigation select { width: auto; max-width: 100%; }
.canvas-frame { position: relative; font: 400 .75rem/1.5 system-ui, sans-serif; }
.canvas-viewport {
  position: relative;
  height: clamp(320px, 55vh, 560px);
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
  background: var(--paper-color, #fffef8);
  border: 1px solid #d1cabb;
  color: #27261f;
  cursor: auto;
}
.canvas-node[data-paper-kind="sticky"] { width: min(170px, calc(100% - 40px)); border-color: #342c251e; box-shadow: 2px 3px 0 #30291a19; }
.canvas-node[data-paper-kind="group"] { border-block-start: 3px solid #595445; }
.canvas-node[data-paper-kind="correspondence"] { border-block-start: 3px solid #4d7480; }
.canvas-node.canvas-node-figure { width: max-content; max-width: min(310px, calc(100% - 40px)); border: 0; background: transparent; box-shadow: none; }
.canvas-node-head { display: flex; align-items: center; }
.canvas-node-head > :deep(.canvas-paper-heading) { flex: 1; }
.canvas-move { cursor: move; touch-action: none; }
.canvas-reading {
  position: absolute;
  z-index: 2;
  right: var(--space-2);
  bottom: var(--space-2);
  width: min(340px, calc(100% - 24px));
  max-height: calc(100% - 24px);
  overflow: auto;
  background: var(--paper-color, #fffef8);
  border: 1px solid #a7a08e;
  box-shadow: 3px 4px 0 #30291a26;
}
.canvas-reading header { display: flex; align-items: center; gap: var(--space-1); padding: var(--space-2); }
.canvas-reading header strong { flex: 1; font: 700 .8rem/1.25 system-ui, sans-serif; overflow-wrap: anywhere; }
</style>
