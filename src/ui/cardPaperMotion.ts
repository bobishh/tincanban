import type { PaperFigure } from "../domain/cardCanvas"

type PaperBounds = { x: number; y: number; width: number; height: number }
const timing = { duration: 360, easing: "cubic-bezier(.22,.65,.32,1)", fill: "both" } as const

export function animatePaperFold(surface: HTMLElement, face: HTMLElement, folded: PaperBounds, unfolded: PaperBounds, figure: PaperFigure, label: string, opening: boolean) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !folded.width || !unfolded.height) return
  const accordion = figure === "strip"
  const layers = accordion ? 3 : 2
  const faceHeight = unfolded.height / layers
  const angle = Math.acos(Math.min(.98, Math.max(.06, folded.height / unfolded.height))) * 180 / Math.PI
  const narrow = `translate(${folded.x - unfolded.x}px, ${folded.y - unfolded.y}px) scaleX(${folded.width / unfolded.width})`
  const overlay = document.createElement("div")
  overlay.className = "canvas-paper-motion"
  overlay.setAttribute("aria-hidden", "true")
  overlay.style.width = `${unfolded.width}px`
  overlay.style.height = `${unfolded.height}px`
  overlay.style.left = `${unfolded.x}px`
  overlay.style.top = `${unfolded.y}px`
  surface.append(overlay)

  const frames = (folded: string, flat: string) => (opening ? [folded, flat] : [flat, folded]).map(transform => ({ transform }))
  const animations = [
    overlay.animate(frames(narrow, "translate(0, 0) scaleX(1)"), timing),
    overlay.animate([{ opacity: .98 }, { opacity: .98, offset: .7 }, { opacity: 0 }], timing),
    face.animate([{ opacity: 0 }, { opacity: 0, offset: .58 }, { opacity: 1 }], timing),
  ]
  let hinge = overlay
  for (let i = 0; i < layers; i++) {
    const panel = document.createElement("div")
    panel.className = "canvas-paper-motion-panel"
    panel.style.height = `${faceHeight}px`
    panel.style.top = i ? "100%" : "0"
    hinge.append(panel)
    if (i === 0 && accordion) {
      const title = document.createElement("span")
      title.className = "canvas-paper-motion-label"
      title.textContent = label
      panel.append(title)
    }
    const degrees = (i === 0 ? 1 : i % 2 ? -2 : 2) * angle
    animations.push(panel.animate(frames(`rotateX(${degrees}deg)`, "rotateX(0deg)"), timing))
    hinge = panel
  }

  const stop = () => {
    overlay.remove()
    for (const animation of animations) animation.cancel()
  }
  animations[0]!.finished.then(stop, () => undefined)
  return stop
}
