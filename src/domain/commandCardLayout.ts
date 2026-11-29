import { cardCanvasSchema, readCardCanvas } from "./cardCanvas"
import { cardCanvasValueKey } from "./cardCanvasPreferences"
import type { CommandHandler } from "./commandHandlerTypes"
import { err } from "./commandTypes"
import { isItem, type Item } from "./entitySchemas"
import { canonicalizeJson } from "./identityCrypto"

export const setCardLayout: CommandHandler<"setCardLayout"> = (doc, command) => {
  if (command.entityId.startsWith("application-source:")) return err("permission_denied", "Application source records are immutable")
  const item = doc.entities[command.entityId]
  if (!isItem(item)) return err("not_found", "Card is unavailable")
  const layout = cardCanvasSchema.safeParse(command.value)
  if (!layout.success) return err("invalid_input", "Invalid card layout")
  if (canonicalizeJson(readCardCanvas(item) ?? null) !== canonicalizeJson(command.expected))
    return err("conflict", "Card layout changed. Cancel and reopen the layout editor.")
  const encoded = canonicalizeJson(layout.data)
  return { ok: true, value: { changedEntityIds: [item.id], apply: draft => {
    (draft.entities[item.id] as Item).values[cardCanvasValueKey] = encoded
  } } }
}
