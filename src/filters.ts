import type { EntityId, Item } from "./domain/model"

export type FilterRange = { min: string; max: string }

export type BoardFilters = {
  columnId: EntityId | ""
  fieldValues: Record<EntityId, string>
  numberRanges: Record<EntityId, FilterRange>
  dateRanges: Record<EntityId, FilterRange>
}

export function defaultBoardFilters(): BoardFilters {
  return { columnId: "", fieldValues: {}, numberRanges: {}, dateRanges: {} }
}

export function activeFilterCount(filters: BoardFilters): number {
  return Number(Boolean(filters.columnId))
    + Object.values(filters.fieldValues).filter(Boolean).length
    + Object.values(filters.numberRanges).filter(hasRangeBound).length
    + Object.values(filters.dateRanges).filter(hasRangeBound).length
}

export function isFieldFiltered(filters: BoardFilters, fieldId: EntityId) {
  return Boolean(filters.fieldValues[fieldId] || hasRangeBound(filters.numberRanges[fieldId]) || hasRangeBound(filters.dateRanges[fieldId]))
}

function hasRangeBound(range: FilterRange | undefined) {
  return range?.min || range?.max
}

function matchesRange(value: unknown, range: FilterRange, kind: "number" | "date") {
  if (!hasRangeBound(range)) return true
  if (kind === "number") {
    if (typeof value !== "number") return false
    return (!range.min || value >= Number(range.min)) && (!range.max || value <= Number(range.max))
  }
  if (typeof value !== "string") return false
  return (!range.min || value >= range.min) && (!range.max || value <= range.max)
}

export function matchesItemFilters(item: Item, columnId: EntityId, filters: BoardFilters) {
  if (filters.columnId && filters.columnId !== columnId) return false

  for (const [fieldId, expected] of Object.entries(filters.fieldValues)) {
    if (!expected) continue
    const actual = item.values[fieldId]
    if (expected === "__true" ? actual !== true : expected === "__false" ? actual !== false : actual !== expected) return false
  }
  for (const [fieldId, range] of Object.entries(filters.numberRanges)) {
    if (!matchesRange(item.values[fieldId], range, "number")) return false
  }
  for (const [fieldId, range] of Object.entries(filters.dateRanges)) {
    if (!matchesRange(item.values[fieldId], range, "date")) return false
  }
  return true
}
