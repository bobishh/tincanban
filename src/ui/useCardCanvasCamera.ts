import { computed, shallowRef } from "vue"

type Point = { x: number; y: number }
type Pointer = { origin: Point; point: Point; canPan: boolean }

export function useCardCanvasCamera() {
  const camera = shallowRef({ x: 0, y: 0, scale: 1 })
  const pointers = new Map<number, Pointer>()
  let suppressClick = false
  const transform = computed(() => `translate(${camera.value.x}px, ${camera.value.y}px) scale(${camera.value.scale})`)
  const point = (event: PointerEvent | WheelEvent) => ({ x: event.clientX, y: event.clientY })

  function moveCamera(from: Point, to: Point, scale: number) {
    const previous = camera.value
    const nextScale = Math.min(2, Math.max(0.25, scale))
    const ratio = nextScale / previous.scale
    camera.value = { x: to.x - (from.x - previous.x) * ratio, y: to.y - (from.y - previous.y) * ratio, scale: nextScale }
  }

  function start(event: PointerEvent, paperGrab = false) {
    if (!pointers.size) suppressClick = false
    const target = event.target as Element
    if (event.button !== 0) return
    const interactive = Boolean(target.closest("button, input, textarea, select, a, [contenteditable]"))
    if (event.pointerType === "mouse" && (interactive || target.closest("[data-canvas-block]"))) return
    const origin = point(event)
    pointers.set(event.pointerId, { origin, point: origin, canPan: !interactive && !paperGrab })
    if (event.pointerType === "mouse") (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  }

  function move(event: PointerEvent) {
    const pointer = pointers.get(event.pointerId)
    if (!pointer) return
    if (!pointer.canPan && pointers.size < 2) {
      pointer.point = point(event)
      return
    }
    const before = gesture()
    pointer.point = point(event)
    const after = gesture()
    suppressClick ||= pointers.size > 1 || Math.hypot(pointer.point.x - pointer.origin.x, pointer.point.y - pointer.origin.y) > 4
    const { left, top } = (event.currentTarget as HTMLElement).getBoundingClientRect()
    moveCamera({ x: before.center.x - left, y: before.center.y - top },
      { x: after.center.x - left, y: after.center.y - top }, camera.value.scale * after.distance / before.distance)
  }

  function gesture() {
    const [first, second] = [...pointers.values()].map(pointer => pointer.point)
    if (!second) return { center: first!, distance: 1 }
    return {
      center: { x: (first!.x + second.x) / 2, y: (first!.y + second.y) / 2 },
      distance: Math.max(1, Math.hypot(second.x - first!.x, second.y - first!.y)),
    }
  }

  function end(event: PointerEvent) { pointers.delete(event.pointerId) }

  function click(event: MouseEvent) {
    if (!suppressClick || event.detail === 0) return
    event.preventDefault()
    event.stopPropagation()
    suppressClick = false
  }

  function wheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    const { left, top } = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const anchor = { x: event.clientX - left, y: event.clientY - top }
    moveCamera(anchor, anchor, camera.value.scale * Math.exp(-event.deltaY * 0.01))
  }

  function zoom(factor: number, viewport: HTMLElement) {
    const center = { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 }
    moveCamera(center, center, camera.value.scale * factor)
  }

  function focus(position: Point) {
    const { scale } = camera.value
    camera.value = { x: 20 - position.x * scale, y: 20 - position.y * scale, scale }
  }

  function fit(boxes: Array<Point & { width: number; height: number }>, viewport: HTMLElement) {
    if (!boxes.length) return
    const left = Math.min(...boxes.map(box => box.x))
    const top = Math.min(...boxes.map(box => box.y))
    const right = Math.max(...boxes.map(box => box.x + box.width))
    const bottom = Math.max(...boxes.map(box => box.y + box.height))
    const scale = Math.max(0.25, Math.min(1, (viewport.clientWidth - 40) / (right - left), (viewport.clientHeight - 40) / (bottom - top)))
    camera.value = { scale, x: 20 - left * scale, y: 20 - top * scale }
  }

  return { camera, transform, start, move, end, click, wheel, zoom, focus, fit,
    pinching: () => pointers.size > 1, suppressTap: () => { suppressClick = true } }
}
