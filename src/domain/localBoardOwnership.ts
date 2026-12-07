import { stats, type Doc } from "@automerge/automerge/slim"
import { canonicalizeJson } from "./identityCrypto"
import { hasEntityKind, type WorkspaceDocumentV2 } from "./model"
import type { WorkspaceRole } from "./permissions"
import { createWorkspaceDoc } from "./seeds"

export type IdentityLocalBoardChoicePlan = {
  previousPersonId: string
  discardUntouchedDefaultIds: string[]
  ownedBoards: Array<{ workspaceId: string; title: string }>
}

/** Signed current authority decides ownership. The document owner is immutable genesis evidence. */
export function addLocalBoardCandidate(plan: IdentityLocalBoardChoicePlan, doc: Doc<WorkspaceDocumentV2>, role: WorkspaceRole): void {
  if (role !== "owner" || !doc.id) return
  if (isUntouchedDefaultBoard(doc)) plan.discardUntouchedDefaultIds.push(doc.id)
  else plan.ownedBoards.push({ workspaceId: doc.id, title: doc.title })
}

function isUntouchedDefaultBoard(doc: Doc<WorkspaceDocumentV2>): boolean {
  return stats(doc).numChanges === 1 && matchesDefaultSeed(doc)
}

/** Automatic member-profile publication does not make the starter a preferred board after sign-in. */
export function isEmptyDefaultBoard(doc: WorkspaceDocumentV2): boolean {
  if (doc.title !== "Untitled") return false
  return matchesDefaultSeed({ ...doc, entities: Object.fromEntries(Object.entries(doc.entities)
    .filter(([, entity]) => !hasEntityKind(entity, "member_profile"))) })
}

function matchesDefaultSeed(doc: WorkspaceDocumentV2): boolean {
  if (doc.title !== "Untitled") return false
  const boards = Object.values(doc.entities).filter(entity => hasEntityKind(entity, "board"))
  if (boards.length !== 1 || boards[0]?.title !== "Untitled" || boards[0].preset?.key !== "blank") return false
  try {
    const expected = createWorkspaceDoc("identity-local-board-baseline", "Untitled", "baseline-owner", "blank",
      "2000-01-01T00:00:00.000Z")
    return canonicalizeJson(normalizeSeed(doc)) === canonicalizeJson(normalizeSeed(expected))
  } catch {
    return false
  }
}

function normalizeSeed(value: WorkspaceDocumentV2): unknown {
  const idAliases = new Map<string, string>([[value.id, "workspace"]])
  for (const entity of Object.values(value.entities)) {
    if (hasEntityKind(entity, "board")) idAliases.set(entity.id, "board")
    else if ("placement" in entity) idAliases.set(entity.id, `${entity.kind}:${entity.placement.rank}`)
    if (hasEntityKind(entity, "field") && entity.valueType === "select") {
      for (const option of Object.values(entity.options)) {
        idAliases.set(option.id, `option:${entity.placement.rank}:${option.rank}`)
      }
    }
  }
  const visit = (current: unknown, key = ""): unknown => {
    if (typeof current === "string") {
      if (key === "createdAt" || key === "updatedAt") return "<seed-time>"
      if (key === "ownerPersonId") return "<seed-owner>"
      return idAliases.get(current) ?? current
    }
    if (Array.isArray(current)) return current.map(item => visit(item))
    if (!current || typeof current !== "object") return current
    const entries = Object.entries(current as Record<string, unknown>).map(([entryKey, entryValue]) => {
      const alias = key === "entities" || key === "options" ? idAliases.get(entryKey) ?? entryKey : entryKey
      return [alias, visit(entryValue, entryKey)] as const
    })
    return Object.fromEntries(entries)
  }
  return visit(value)
}
