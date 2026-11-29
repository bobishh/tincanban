import type { CardCanvas } from "../domain/cardCanvas"
import type { NoteColor } from "../domain/cardPaper"
import type { Document } from "../types"
import type { FieldDefinition } from "../domain/entitySchemas"

export type CardContentBlock = { id: string; title: string; count?: number } & (
  { kind: "description" | "files" | "subitems" | "fields" | "correspondence" } |
  { kind: "field"; field: FieldDefinition } |
  { kind: "sticky" | "sheet" | "file"; document: Document; color?: NoteColor }
)

export type CardCanvasNode = CardContentBlock | { id: string; title: string; kind: "group"; blocks: CardContentBlock[] }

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
