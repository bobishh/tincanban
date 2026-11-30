import { z } from "zod"

export const noteColors = ["yellow", "blue", "pink", "green", "orange", "lilac"] as const
export type NoteColor = typeof noteColors[number]
export const sheetKind = "card-sheet"
const stickyPrefix = "card-sticky:"
export const stickyKind = (color: NoteColor) => `${stickyPrefix}${color}`

export function stickyColor(kind: string): NoteColor | undefined {
  if (!kind.startsWith(stickyPrefix)) return
  return noteColors.find(color => stickyKind(color) === kind)
}

export const sketchSize = { width: 480, height: 240 } as const
export const sketchInks = { graphite: "#28231b", rust: "#9b4435", indigo: "#2b557a" } as const
export type SketchInk = keyof typeof sketchInks
const sketchPoint = z.tuple([z.int().min(0).max(sketchSize.width), z.int().min(0).max(sketchSize.height)])
const sketchStroke = z.strictObject({ ink: z.enum(["graphite", "rust", "indigo"]), points: z.array(sketchPoint).min(1) })
const noteDrawing = z.array(sketchStroke)
export type SketchPoint = z.infer<typeof sketchPoint>
export type SketchStroke = z.infer<typeof sketchStroke>
export type NoteDrawing = z.infer<typeof noteDrawing>
export type CardPaperDraft = { id?: string; title: string; content: string; color?: NoteColor; drawing?: NoteDrawing }

const drawingReference = /^\[tincanban-sketch-v1\]: #([A-Za-z0-9+/=]+)\n\n/

export function readStickyNote(source: string) {
  const reference = drawingReference.exec(source)
  if (reference) {
    try {
      const result = noteDrawing.safeParse(JSON.parse(atob(reference[1]!)))
      if (result.success) return { content: source.slice(reference[0].length), drawing: result.data }
    } catch { /* Leave unrecognized Markdown intact. */ }
  }
  return { content: source, drawing: [] }
}

export function writeStickyNote(content: string, drawing?: NoteDrawing) {
  return drawing?.length ? `[tincanban-sketch-v1]: #${btoa(JSON.stringify(drawing))}\n\n${content}` : content
}
