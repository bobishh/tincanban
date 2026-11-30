import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./model"
import type { HistoryEntry } from "./historyTypes"
export type { HistoryEntry } from "./historyTypes"

type ChangeMeta = ReturnType<typeof Automerge.getChangesMetaSince>[number]

export function projectDocumentHistory(doc: Automerge.Doc<WorkspaceDocumentV2>): HistoryEntry[] {
  return Automerge.getChangesMetaSince(doc, []).map(historyEntry)
}

function historyEntry(change: ChangeMeta): HistoryEntry {
  let action = "change"
  let entityIds: string[] = []
  let personId: string | undefined
  let deviceId: string | undefined
  let isLegacy = true
  let authorLabel = "Imported"

  if (change.message) {
    try {
      const meta: unknown = JSON.parse(change.message)
      if (isTransactionMetadata(meta)) {
        action = meta.action || "change"
        entityIds = meta.entityIds
        personId = meta.personId
        deviceId = meta.deviceId
        authorLabel = personId ? "Unverified author" : "System change"
        isLegacy = false
      } else {
        isLegacy = true
        authorLabel = "Imported"
        action = change.message
      }
    } catch {
      isLegacy = true
      authorLabel = "Imported"
      action = change.message
    }
  }

  return {
    hash: change.hash,
    time: change.time,
    actor: change.actor,
    action,
    entityIds,
    personId,
    deviceId,
    authorLabel,
    isLegacy,
    message: change.message,
  }
}

function isTransactionMetadata(value: unknown): value is { version: 1; action: string; entityIds: string[]; personId?: string; deviceId?: string } {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return candidate.version === 1 && typeof candidate.action === "string"
    && Array.isArray(candidate.entityIds) && candidate.entityIds.every(id => typeof id === "string")
    && (candidate.personId === undefined || typeof candidate.personId === "string")
    && (candidate.deviceId === undefined || typeof candidate.deviceId === "string")
}

export function createEntityHistoryProjection() {
  let basis: { workspaceId: string; entityId: string; heads: string[]; entries: HistoryEntry[] } | undefined
  return (doc: Automerge.Doc<WorkspaceDocumentV2>, entityId: string) => {
    const heads = Automerge.getHeads(doc)
    const previous = basis?.workspaceId === doc.id && basis.entityId === entityId ? basis : undefined
    if (previous && sameHeads(heads, previous.heads)) return previous.entries

    let entries: HistoryEntry[] | undefined
    if (previous && heads.length === 1 && Automerge.hasHeads(doc, previous.heads)) {
      const [change, other] = Automerge.getChangesMetaSince(doc, previous.heads)
      // A single descendant preserves the native ordering of every existing entry.
      if (change && !other && sameHeads(change.deps, previous.heads)) {
        const entry = historyEntry(change)
        entries = entry.entityIds.includes(entityId) ? [...previous.entries, entry] : previous.entries
      }
    }

    entries ??= projectEntityHistory(doc, entityId)
    basis = { workspaceId: doc.id, entityId, heads, entries }
    return entries
  }
}

function sameHeads(left: string[], right: string[]) {
  return left.length === right.length && left.every(head => right.includes(head))
}

export function projectEntityHistory(doc: Automerge.Doc<WorkspaceDocumentV2>, entityId: string): HistoryEntry[] {
  const allHistory = projectDocumentHistory(doc)
  return allHistory.filter((entry) => entry.entityIds.includes(entityId))
}
