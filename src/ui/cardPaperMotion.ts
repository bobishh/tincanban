import type { PaperFigure } from "../domain/cardCanvas"

type PaperSize = { width: number; height: number }
type PaperBounds = { x: number; y: number } & PaperSize
type FoldStep = { axis: keyof PaperSize; closed: PaperSize; open: PaperSize }
type Facet = { polygon: string; origin: string; turn: string }

const front = "cubic-bezier(.25,.44,.35,1)"
const stripTiming = 174
const figureTiming = 278
const settleTiming = 145

const facets: Partial<Record<PaperFigure, readonly Facet[]>> = {
  crane: [
    { polygon: "34% 47%,65% 2%,58% 44%,60% 64%,40% 90%", origin: "52% 58%", turn: "rotateY(-126deg)" },
    { polygon: "60% 64%,58% 44%,90% 32%,100% 16%,96% 46%,76% 60%", origin: "59% 54%", turn: "rotateY(142deg)" },
    { polygon: "0 42%,16% 24%,25% 30%,34% 47%,40% 90%,24% 66%,13% 48%", origin: "34% 53%", turn: "rotateZ(-23deg) rotateX(145deg)" },
  ],
  boat: [
    { polygon: "0 65%,55% 69%,100% 64%,83% 92%,18% 92%", origin: "52% 69%", turn: "rotateX(-153deg)" },
    { polygon: "20% 67%,50% 3%,55% 69%", origin: "50% 69%", turn: "rotateY(-135deg)" },
    { polygon: "55% 69%,69% 25%,86% 65%,100% 64%", origin: "60% 69%", turn: "rotateY(152deg)" },
  ],
  diamond: [
    { polygon: "0 43%,50% 0,50% 57%", origin: "50% 55%", turn: "rotateY(-150deg)" },
    { polygon: "50% 0,100% 43%,50% 57%", origin: "50% 55%", turn: "rotateY(150deg)" },
    { polygon: "0 43%,50% 57%,100% 43%,50% 100%", origin: "50% 53%", turn: "rotateX(-152deg)" },
  ],
  envelope: [{ polygon: "0 0,100% 0,50% 66%", origin: "50% 1%", turn: "rotateX(154deg)" }],
  folder: [{ polygon: "0 42%,100% 34%,95% 100%,0 100%", origin: "50% 88%", turn: "rotateX(-141deg)" }],
}

function foldSteps(folded: PaperSize, unfolded: PaperSize, figure: PaperFigure) {
  const steps: FoldStep[] = []
  let closed = { width: Math.min(folded.width, unfolded.width), height: Math.min(folded.height, unfolded.height) }
  const axes = figure === "strip" ? ["width", "height"] as const : ["height", "width"] as const
  for (const axis of axes) {
    while (closed[axis] < unfolded[axis]) {
      const open = { ...closed, [axis]: Math.min(unfolded[axis], closed[axis] * 2) }
      steps.push({ axis, closed, open })
      closed = open
    }
  }
  return steps
}

function layer(className: string, parent: HTMLElement) {
  const element = document.createElement("div")
  element.className = className
  parent.append(element)
  return element
}

function size(element: HTMLElement, value: PaperSize) {
  element.style.width = `${value.width}px`
  element.style.height = `${value.height}px`
}

export function animatePaperFold(surface: HTMLElement, face: HTMLElement, folded: PaperBounds, unfolded: PaperBounds, figure: PaperFigure, label: string, opening: boolean) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || Math.min(folded.width, folded.height, unfolded.width, unfolded.height) <= 0) return
  const steps = foldSteps(folded, unfolded, figure)
  const shape = facets[figure]
  const lead = shape ? figureTiming : 0
  const duration = lead + steps.length * stripTiming + settleTiming
  const overlay = layer("canvas-paper-motion", surface)
  overlay.dataset.figure = figure
  overlay.setAttribute("aria-hidden", "true")
  size(overlay, unfolded)
  overlay.style.left = `${unfolded.x}px`
  overlay.style.top = `${unfolded.y}px`
  const animations: Animation[] = []

  function play(element: HTMLElement, frames: Keyframe[], start: number, length: number, fill: FillMode = "none") {
    animations.push(element.animate(frames, { duration: length, delay: opening ? start : duration - start - length,
      direction: opening ? "normal" : "reverse", easing: front, fill }))
  }

  function stage(at: number, length: number) {
    const element = layer("canvas-paper-motion-stage", overlay)
    play(element, [{ opacity: 1 }, { opacity: 1 }], at, length)
    return element
  }

  if (shape) {
    const silhouette = layer("canvas-paper-motion-silhouette", stage(0, lead))
    size(silhouette, folded)
    const packet = layer("canvas-paper-motion-panel", silhouette)
    size(packet, steps[0]?.closed ?? unfolded)
    play(packet, [{ opacity: 0 }, { opacity: 0, offset: .55 }, { opacity: 1 }], 0, lead, "both")
    shape.forEach(({ polygon, origin, turn }, index) => {
      const facet = layer("canvas-paper-motion-facet", silhouette)
      facet.style.clipPath = `polygon(${polygon})`
      facet.style.transformOrigin = origin
      play(facet, [{ transform: "none", opacity: 1 }, { transform: turn, opacity: 0.32 }], index * 26, lead - index * 26, "both")
    })
  }
  steps.forEach(({ axis, closed, open }, index) => {
    const delay = lead + index * stripTiming
    const step = stage(delay, stripTiming)
    size(step, open)
    const packet = layer("canvas-paper-motion-panel", step)
    size(packet, closed)
    if (figure === "strip") {
      const title = layer("canvas-paper-motion-label", packet)
      title.textContent = label
    }
    const flap = layer("canvas-paper-motion-panel canvas-paper-motion-flap", step)
    const horizontal = axis === "width"
    flap.dataset.axis = axis
    size(flap, { ...open, [axis]: open[axis] - closed[axis] })
    flap.style[horizontal ? "left" : "top"] = `${closed[axis]}px`
    const turn = horizontal ? "rotateY" : "rotateX"
    const angle = horizontal || index % 2 ? -172 : 172
    play(flap, [{ transform: `${turn}(${angle}deg)`, filter: "brightness(.78)" },
      { transform: `${turn}(0deg)`, filter: "brightness(1)" }], delay, stripTiming, "both")
  })

  const landing = stage(duration - settleTiming, settleTiming)
  size(layer("canvas-paper-motion-panel", landing), unfolded)
  const clock = overlay.animate([
    { opacity: opening ? 1 : 0 },
    { opacity: 1, offset: opening ? 1 - settleTiming / duration : settleTiming / duration },
    { opacity: opening ? 0 : 1 },
  ], { duration, fill: "both" })
  animations.push(clock)
  const reveal = { duration, fill: "both" } as const
  animations.push(face.animate([{ opacity: 0 }, { opacity: 0, offset: 1 - settleTiming / duration }, { opacity: 1 }], reveal))
  play(overlay, [
    { transform: `translate(${folded.x - unfolded.x}px, ${folded.y - unfolded.y}px)` },
    { transform: "translate(0px, 0px)" },
  ], 0, duration, "both")

  const stop = () => {
    overlay.remove()
    for (const animation of animations) animation.cancel()
  }
  void clock.finished.then(stop, () => undefined)
  return { stop, duration }
}
