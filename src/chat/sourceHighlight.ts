import type { Anchor, AnchorSelection } from "./context"

function sourceRange(source: HTMLElement, start: number, end: number): Range | undefined {
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0, node = walker.nextNode(), started = false
  while (node) {
    const length = node.textContent?.length ?? 0
    if (!started && start >= offset && start < offset + length) { range.setStart(node, start - offset); started = true }
    if (started && end <= offset + length) { range.setEnd(node, end - offset); return range }
    offset += length; node = walker.nextNode()
  }
}
function clearMarks(source: HTMLElement) {
  source.querySelectorAll("mark[data-reference-highlight]").forEach(mark => mark.replaceWith(...mark.childNodes))
  source.normalize()
}
function markSelection(source: HTMLElement, selection: AnchorSelection): boolean {
  const resolution = resolveAnchorSelection(source.textContent ?? "", selection)
  if (!("start" in resolution)) return false
  const range = sourceRange(source, resolution.start, resolution.end)
  if (!range) return false
  const mark = document.createElement("mark")
  mark.dataset.referenceHighlight = "true"
  mark.append(range.extractContents()); range.insertNode(mark)
  mark.scrollIntoView({ block: "center" })
  return true
}
export function createSourceHighlighter(setState: (state: string) => void) {
  let observer: MutationObserver | undefined
  let highlightedSource: HTMLElement | undefined
  let frame = 0
  function clear() {
    observer?.disconnect(); observer = undefined
    cancelAnimationFrame(frame); frame = 0
    if (highlightedSource?.isConnected) clearMarks(highlightedSource)
    highlightedSource = undefined
  }
  function highlight(owner: HTMLElement, anchor: Anchor) {
    clear()
    const update = () => {
      if (!owner.isConnected) return
      const id = CSS.escape(anchor.fieldId!)
      const sources = [...owner.querySelectorAll<HTMLElement>(`[data-discussion-field="${id}"][data-discussion-text], [data-discussion-aliases~="${id}"]`)]
      const source = (anchor.selection && sources.find(candidate =>
        "start" in resolveAnchorSelection(candidate.textContent ?? "", anchor.selection!))) || sources[0]
      if (!source) { setState(`Source unavailable${anchor.selection ? ` · ${anchor.selection.exact}` : ""}`); return }
      for (let section = source.closest("details"); section; section = section.parentElement?.closest("details") ?? null) section.open = true
      highlightedSource = source
      if (!anchor.selection) { source.scrollIntoView({ block: "center" }); source.focus({ preventScroll: true }); return }
      observer?.disconnect()
      clearMarks(source)
      const matched = markSelection(source, anchor.selection)
      setState(matched ? "" : `Source changed · ${anchor.selection.exact}`)
      observer?.observe(owner, { childList: true, subtree: true, characterData: true })
    }
    update()
    if (!anchor.selection) return
    observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    })
    observer.observe(owner, { childList: true, subtree: true, characterData: true })
  }
  return { clear, highlight }
}

export type SelectionResolution = { state: "exact" | "relocated"; start: number; end: number } | { state: "changed" | "unavailable" }
export function resolveAnchorSelection(text: string | undefined, selection: AnchorSelection): SelectionResolution {
  if (text === undefined) return { state: "unavailable" }
  const matches = (start: number) => text.slice(start, start + selection.exact.length) === selection.exact &&
    text.slice(Math.max(0, start - selection.prefix.length), start) === selection.prefix &&
    text.slice(start + selection.exact.length, start + selection.exact.length + selection.suffix.length) === selection.suffix
  if (matches(selection.start)) return { state: "exact", start: selection.start, end: selection.end }
  const candidates: number[] = []
  for (let start = text.indexOf(selection.exact); start >= 0; start = text.indexOf(selection.exact, start + 1)) {
    if (matches(start)) candidates.push(start)
    if (candidates.length > 1) return { state: "changed" }
  }
  return candidates.length === 1 ? { state: "relocated", start: candidates[0]!, end: candidates[0]! + selection.exact.length } : { state: "changed" }
}
