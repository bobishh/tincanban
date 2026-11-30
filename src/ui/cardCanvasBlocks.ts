import type { CardCanvas, PaperFigure } from "../domain/cardCanvas"
import type { NoteColor } from "../domain/cardPaper"
import type { Document } from "../types"
import type { FieldDefinition } from "../domain/entitySchemas"

export type CardContentBlock = { id: string; title: string; count?: number } & (
  { kind: "description" | "files" | "subitems" | "fields" | "correspondence" | "originals" | "history" } |
  { kind: "field"; field: FieldDefinition } |
  { kind: "sticky" | "sheet" | "file"; document: Document; color?: NoteColor }
)

export type CardCanvasNode = CardContentBlock | { id: string; title: string; kind: "group"; blocks: CardContentBlock[] }

export function defaultPaperFigure(node: CardCanvasNode): PaperFigure | undefined {
  if (node.kind === "sheet" || node.kind === "field" || node.kind === "history" || node.kind === "originals") return "strip"
  if (node.kind === "correspondence") return "envelope"
  if (node.kind === "group" && node.blocks.every(block => block.kind === "file" || block.kind === "sheet")) return "folder"
}

export type CanvasBox = { x: number; y: number; width: number; height: number }

export function makeRoomForPaper(paper: CanvasBox, neighbors: Array<CanvasBox & { id: string }>) {
  const gap = 12
  const placed = [paper]
  const stationary: CanvasBox[] = []
  const adjustments = new Map<string, { x: number; y: number }>()
  const distance = (box: CanvasBox) => Math.abs(box.x - paper.x) + Math.abs(box.y - paper.y)
  const ordered = [...neighbors].sort((a, b) => distance(a) - distance(b))
  const touches = (a: CanvasBox, b: CanvasBox) => a.x < b.x + b.width + gap && a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap && a.y + a.height + gap > b.y
  function movePast(box: CanvasBox, axis: "x" | "y", size: "width" | "height") {
    const moved = { ...box }
    for (const obstacle of [...placed, ...stationary].sort((a, b) => a[axis] - b[axis])) {
      if (touches(moved, obstacle)) moved[axis] = obstacle[axis] + obstacle[size] + gap
    }
    return moved
  }
  for (const node of ordered) {
    if (!placed.some(box => touches(node, box))) {
      stationary.push(node)
      continue
    }
    const right = movePast(node, "x", "width")
    const down = movePast(node, "y", "height")
    const result = right.x - node.x < down.y - node.y ? right : down
    placed.push(result)
    adjustments.set(node.id, { x: result.x - node.x, y: result.y - node.y })
  }
  return adjustments
}

export function groupCardBlocks(blocks: CardContentBlock[], groups: CardCanvas["groups"]): CardCanvasNode[] {
  const byId = new Map(blocks.map(block => [block.id, block]))
  const groupByBlock = new Map<string, CardCanvasNode>()
  for (const group of groups) {
    const members = group.blocks.flatMap(id => byId.get(id) ?? [])
    if (!members.length) continue
    const node: CardCanvasNode = { id: group.id, title: group.title, kind: "group", blocks: members }
    for (const member of members) groupByBlock.set(member.id, node)
  }
  return [...new Set(blocks.map(block => groupByBlock.get(block.id) ?? block))]
}
