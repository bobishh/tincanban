<script setup lang="ts">
import { onBeforeUnmount, ref, useTemplateRef, watchEffect } from "vue"
import { sketchInks, sketchSize, type NoteDrawing, type SketchInk, type SketchPoint, type SketchStroke } from "../domain/cardPaper"

const props = defineProps<{ drawing: NoteDrawing; editable?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ "update:drawing": [drawing: NoteDrawing] }>()
const canvas = useTemplateRef<HTMLCanvasElement>("canvas")
const ink = ref<SketchInk>("graphite")
const erasing = ref(false)
const undoStack = ref<NoteDrawing[]>([])
const redoStack = ref<NoteDrawing[]>([])
const resolution = 2
let active: { pointerId: number; stroke?: SketchStroke; remaining: NoteDrawing } | undefined
let frame = 0

function renderStroke(context: CanvasRenderingContext2D, stroke: SketchStroke) {
  const [first, ...rest] = stroke.points
  if (!first) return
  const color = sketchInks[stroke.ink]
  context.beginPath()
  if (!rest.length) {
    context.arc(first[0], first[1], 1.65, 0, Math.PI * 2)
    context.fillStyle = color
    context.fill()
    return
  }
  context.moveTo(...first)
  let previous = first
  for (const point of rest) {
    context.quadraticCurveTo(...previous, (previous[0] + point[0]) / 2, (previous[1] + point[1]) / 2)
    previous = point
  }
  context.lineTo(...previous)
  context.strokeStyle = color
  context.lineWidth = 3.3
  context.lineCap = "round"
  context.lineJoin = "round"
  context.stroke()
}

function invalidate() {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const context = canvas.value?.getContext("2d")
    if (!context) return
    context.setTransform(resolution, 0, 0, resolution, 0, 0)
    context.clearRect(0, 0, sketchSize.width, sketchSize.height)
    for (const stroke of active?.remaining ?? props.drawing) renderStroke(context, stroke)
    if (active?.stroke) renderStroke(context, active.stroke)
  })
}

watchEffect(() => { if (canvas.value && props.drawing) invalidate() }, { flush: "post" })
onBeforeUnmount(() => cancelAnimationFrame(frame))

function location(event: PointerEvent, element: HTMLCanvasElement): SketchPoint {
  const bounds = element.getBoundingClientRect()
  const x = Math.round((event.clientX - bounds.left) * sketchSize.width / bounds.width)
  const y = Math.round((event.clientY - bounds.top) * sketchSize.height / bounds.height)
  return [Math.max(0, Math.min(sketchSize.width, x)), Math.max(0, Math.min(sketchSize.height, y))]
}

function nearSegment(point: SketchPoint, start: SketchPoint, end: SketchPoint) {
  const dx = end[0] - start[0], dy = end[1] - start[1]
  const x = point[0] - start[0], y = point[1] - start[1]
  const position = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(x - position * dx, y - position * dy) <= 11
}

function sample(event: PointerEvent, element: HTMLCanvasElement) {
  if (!active) return
  const point = location(event, element)
  const points = active.stroke?.points
  if (points) {
    const previous = points.at(-1)
    if (!previous || Math.hypot(point[0] - previous[0], point[1] - previous[1]) >= 2.5) points.push(point)
  } else {
    const remaining = active.remaining.filter(stroke =>
      !stroke.points.some((end, index) => nearSegment(point, stroke.points[index - 1] ?? end, end)))
    if (remaining.length !== active.remaining.length) active.remaining = remaining
  }
}

function start(event: PointerEvent) {
  const element = canvas.value
  if (!props.editable || props.disabled || !element || active || event.button !== 0) return
  element.setPointerCapture(event.pointerId)
  active = { pointerId: event.pointerId, remaining: props.drawing, stroke: erasing.value ? undefined : { ink: ink.value, points: [] } }
  sample(event, element)
  invalidate()
}

function move(event: PointerEvent) {
  const element = canvas.value
  if (!element || active?.pointerId !== event.pointerId) return
  const events = event.getCoalescedEvents?.()
  for (const entry of events?.length ? events : [event]) sample(entry, element)
  invalidate()
}

function finish(event: PointerEvent) {
  if (!active || active.pointerId !== event.pointerId) return
  const { remaining, stroke } = active
  active = undefined
  if (stroke || remaining !== props.drawing) {
    undoStack.value.push(props.drawing)
    redoStack.value = []
    emit("update:drawing", stroke ? [...remaining, stroke] : remaining)
  }
  invalidate()
}

function restore(from: NoteDrawing[], to: NoteDrawing[]) {
  const previous = from.pop()
  if (!previous) return
  to.push(props.drawing)
  emit("update:drawing", previous)
}
</script>

<template>
  <div class="note-sketch" :class="{ 'note-sketch-editor': editable }">
    <div v-if="editable" class="note-sketch-tools" role="group" aria-label="Drawing tools">
      <button class="paper-text-button" type="button" :aria-pressed="!erasing" :disabled="disabled" @click="erasing = false">Pen</button>
      <button class="paper-text-button" type="button" :aria-pressed="erasing" :disabled="disabled" @click="erasing = true">Eraser</button>
      <select v-model="ink" aria-label="Ink color" :disabled="disabled || erasing">
        <option v-for="(_, name) in sketchInks" :key="name" :value="name">{{ name }}</option>
      </select>
      <button class="paper-text-button" type="button" aria-label="Undo stroke" :disabled="disabled || !undoStack.length" @click="restore(undoStack, redoStack)">Undo</button>
      <button class="paper-text-button" type="button" aria-label="Redo stroke" :disabled="disabled || !redoStack.length" @click="restore(redoStack, undoStack)">Redo</button>
    </div>
    <canvas ref="canvas" :width="sketchSize.width * resolution" :height="sketchSize.height * resolution"
      :role="editable ? undefined : 'img'" :aria-label="editable ? 'Drawing area' : 'Note drawing'"
      @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish" />
  </div>
</template>

<style scoped>
.note-sketch { min-width: 0; }
.note-sketch-tools { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); margin-block-end: var(--space-1); }
.note-sketch-tools select { width: auto; min-height: var(--control-size-compact); padding: var(--space-1) var(--space-2); text-transform: capitalize; }
.note-sketch-tools [aria-pressed="true"] { background: var(--soft); }
.note-sketch canvas { display: block; width: 100%; height: auto; }
.note-sketch-editor canvas { border: 1px solid var(--line); border-image-source: none !important; background: var(--paper-color, var(--panel)); touch-action: none; cursor: crosshair; }
</style>
