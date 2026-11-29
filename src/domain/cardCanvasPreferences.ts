import type { Item } from "./entitySchemas"

// Older workspace readers already preserve scalar item values.
export const cardCanvasValueKey = "@tincanban/card-canvas/v1"
export const cardFieldBlockId = (fieldId: string) => `field:${fieldId}`

type Preferences = { preview?: string[]; noteColorsOnBoard: boolean }
const cache = new WeakMap<Item["values"], { encoded: string; data?: Record<string, unknown>; preferences: Preferences }>()

export function storedCardLayout(item: Pick<Item, "values">) {
  const encoded = item.values[cardCanvasValueKey]
  if (typeof encoded !== "string") return
  const cached = cache.get(item.values)
  if (cached?.encoded === encoded) return cached
  let data: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(encoded)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
  } catch { /* unreadable optional metadata falls back to default presentation */ }
  const value = data?.preview
  const preview = Array.isArray(value) && value.length <= 512 && value.every((id): id is string => typeof id === "string") ? value : undefined
  const saved = { encoded, data, preferences: { preview, noteColorsOnBoard: data?.noteColorsOnBoard === true } }
  cache.set(item.values, saved)
  return saved
}
