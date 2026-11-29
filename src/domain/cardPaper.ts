export const noteColors = ["yellow", "blue", "pink", "green", "orange", "lilac"] as const
export type NoteColor = typeof noteColors[number]
export const sheetKind = "card-sheet"
const stickyPrefix = "card-sticky:"
export const stickyKind = (color: NoteColor) => `${stickyPrefix}${color}`

export function stickyColor(kind: string): NoteColor | undefined {
  if (!kind.startsWith(stickyPrefix)) return
  return noteColors.find(color => stickyKind(color) === kind)
}

export type CardPaperDraft = { id?: string; title: string; content: string; color?: NoteColor }
