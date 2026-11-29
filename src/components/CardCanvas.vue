<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import type { CardCanvas, CanvasPosition } from "../domain/cardCanvas"
import type { CardCanvasNode, CardContentBlock } from "../ui/cardCanvasBlocks"
import CanvasPaperHeading from "./CanvasPaperHeading.vue"
import { useCardCanvasCamera } from "../ui/useCardCanvasCamera"

const props = defineProps<{ nodes: CardCanvasNode[]; layout?: CardCanvas; editing: boolean; busy?: boolean; canDiscuss?: boolean }>()
const emit = defineEmits<{
  move: [position: CanvasPosition]
  collapse: [id: string, collapsed: boolean]
  ungroup: [id: string]
  discuss: [block: CardContentBlock]
}>()
defineSlots<{ default(props: { block: CardContentBlock }): unknown }>()

const viewport = useTemplateRef("viewport")
const reading = useTemplateRef("reading")
const peek = ref("")
const peekNode = computed(() => props.nodes.find(node => node.id === peek.value))
const navigation = useCardCanvasCamera()
const heights = ref<Record<string, number>>({})
const temporary = shallowRef(new Map<string, boolean>())
const frontBlock = ref("")
const draftPosition = shallowRef<CanvasPosition>()
let drag: { pointerId: number; x: number; y: number; position: CanvasPosition } | undefined

watch(() => props.editing, () => { temporary.value = new Map(); peek.value = "" })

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

function collapsed(id: string) {
  return temporary.value.get(id) ?? (props.layout ? props.layout.collapsed.includes(id) : id === "correspondence")
}

function toggle(id: string, member = false) {
  if (props.busy) return
  const value = !collapsed(id)
  if (props.editing) emit("collapse", id, value)
  else if (!value && !member) peek.value = peek.value === id ? "" : id
  else temporary.value = new Map(temporary.value).set(id, value)
}

function foldFor(node: CardCanvasNode) {
  if (node.kind === "correspondence") return "envelope"
  if (node.kind === "files" || node.kind === "group" && node.blocks.every(block => block.kind === "file" || block.kind === "sheet")) return "folder"
  return props.layout?.folds?.[node.id] ?? "dot"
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
      if (!collapsed(blockId) && heights.value[blockId] !== block.offsetHeight) heights.value[blockId] = block.offsetHeight
    }
  })
  observed.set(id, element)
  if (!collapsed(id)) heights.value[id] = element.offsetHeight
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
        <article v-for="node in nodes" :key="node.id" :ref="element => observe(node.id, element)"
          class="canvas-node" :class="{ 'canvas-node-collapsed': collapsed(node.id) }" :style="nodeStyle(node.id)"
          :data-paper-kind="node.kind" :data-paper-color="paperColor(node)" :data-canvas-block="node.id"
          @pointerdown="frontBlock = node.id" @focusin="frontBlock = node.id">
          <CanvasPaperHeading :title="node.title" :collapsed="collapsed(node.id)" :fold="foldFor(node)" :busy="busy" :reading="peek === node.id"
            :count="node.kind === 'group' ? node.blocks.length : undefined" :can-discuss="canDiscuss && node.kind !== 'group'"
            @toggle="toggle(node.id)" @discuss="node.kind !== 'group' && emit('discuss', node)">
            <template v-if="editing" #prefix>
              <button class="paper-text-button canvas-move" type="button" data-canvas-move :aria-label="`Move ${node.title}`"
                :disabled="busy" @pointerdown="frontBlock = node.id; moveStart($event, node.id)" @pointermove="movePointer" @pointerup="moveEnd"
                @pointercancel="moveEnd" @lostpointercapture="moveEnd" @keydown="moveKey($event, node.id)">⠿</button>
            </template>
            <template v-if="editing && node.kind === 'group'" #suffix>
              <button class="paper-text-button" type="button" :disabled="busy" :aria-label="`Ungroup ${node.title}`" @click="emit('ungroup', node.id)">Ungroup</button>
            </template>
          </CanvasPaperHeading>
          <Teleport :to="reading ?? 'body'" :disabled="peek !== node.id || !reading">
            <div v-show="!collapsed(node.id) || peek === node.id" class="canvas-block-content">
              <template v-if="node.kind === 'group'">
                <div v-for="block in node.blocks" :key="block.id" class="canvas-member" :data-paper-color="paperColor(block)">
                  <CanvasPaperHeading :title="block.title" :collapsed="collapsed(block.id)" :fold="foldFor(block)"
                    :busy="busy" :can-discuss="canDiscuss" @toggle="toggle(block.id, true)" @discuss="emit('discuss', block)" />
                  <div v-show="!collapsed(block.id)" class="canvas-member-content"><slot :block="block" /></div>
                </div>
              </template>
              <slot v-else :block="node" />
            </div>
          </Teleport>
        </article>
      </div>
    </div>
    <section v-show="peekNode" class="canvas-reading" :data-paper-color="peekNode && paperColor(peekNode)" :aria-label="peekNode?.title" @keydown.esc.stop="peek = ''">
      <header v-if="peekNode">
        <strong>{{ peekNode.title }}</strong>
        <button v-if="canDiscuss && peekNode.kind !== 'group'" class="paper-text-button" type="button" @click="emit('discuss', peekNode)">Discuss</button>
        <button class="paper-text-button" type="button" aria-label="Close paper preview" @click="peek = ''">Close</button>
      </header>
      <div ref="reading"></div>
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
.canvas-node.canvas-node-collapsed { width: max-content; max-width: min(310px, calc(100% - 40px)); border: 1px solid #d1cabb; }
.canvas-move { cursor: move; touch-action: none; }
.canvas-block-content { padding: 0 var(--space-2) var(--space-2); }
.canvas-member + .canvas-member { border-top: 1px solid #ddd8c9; }
.canvas-member-content { padding: 0 var(--space-2) var(--space-2); }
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
