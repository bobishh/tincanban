import { z } from "zod"
import { storedCardLayout } from "./cardCanvasPreferences"
import type { Item } from "./entitySchemas"

const blockId = z.string().max(262).regex(/^(description|fields|files|subitems|correspondence|originals|history|field:.+|document:.+)$/)
const groupId = z.string().max(64).regex(/^group:[a-z0-9-]+$/)
const nodeId = z.union([blockId, groupId])
const coordinate = z.number().int().min(-1_000_000).max(1_000_000)
export const paperFolds = ["crane", "boat", "diamond"] as const
const canvasAppearances = ["full", "strip", "dot", ...paperFolds] as const
const position = z.strictObject({ id: nodeId, x: coordinate, y: coordinate })
const group = z.strictObject({ id: groupId, title: z.string().trim().min(1).max(120), blocks: z.array(blockId).min(2).max(512) })

export const cardCanvasSchema = z.strictObject({
  positions: z.array(position).max(512),
  collapsed: z.array(nodeId).max(512).optional(),
  groups: z.array(group).max(256),
  preview: z.array(blockId).max(512).nullable(),
  noteColorsOnBoard: z.boolean().optional(),
  folds: z.record(nodeId, z.enum(canvasAppearances)).optional(),
}).refine(layout => unique(layout.positions.map(entry => entry.id)) &&
  unique(layout.groups.map(entry => entry.id)) &&
  unique(layout.groups.flatMap(entry => entry.blocks)) && unique(layout.preview ?? []), "Each block can appear only once")

export type CardCanvas = Omit<z.infer<typeof cardCanvasSchema>, "collapsed">
export type PaperFigure = Exclude<typeof canvasAppearances[number], "full"> | "envelope" | "folder"
export type CanvasPosition = z.infer<typeof position>

function unique(ids: string[]): boolean { return new Set(ids).size === ids.length }

export function readCardCanvas(item: Pick<Item, "values">): CardCanvas | undefined {
  const parsed = cardCanvasSchema.safeParse(storedCardLayout(item)?.data)
  if (parsed.success) {
    const { positions, groups, preview, noteColorsOnBoard, folds } = parsed.data
    return { positions, groups, preview, ...(noteColorsOnBoard !== undefined && { noteColorsOnBoard }), ...(folds && { folds }) }
  }
}
