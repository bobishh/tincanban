import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2, Heads } from "./domain/model"
import { listCommittedWorkspaces } from "./storageJournal"

export type WorkspaceMeta = { id: string; title: string; updatedAt: string; archivedAt?: string | null }

export function partitionCatalog(records: WorkspaceMeta[]) {
  return {
    available: records.filter(record => !record.archivedAt),
    archived: records.filter(record => Boolean(record.archivedAt)),
  }
}

export function includesWorkspaceHeads(doc: Automerge.Doc<WorkspaceDocumentV2>, heads: Heads): boolean {
  if (typeof window !== "undefined") throw new Error("Workspace ancestry checks require a worker")
  const backend = Automerge.getBackend(doc)
  const pending = [...Automerge.getHeads(doc)].sort()
  if (pending.join() === backend.getHeads().sort().join()) return heads.every(hash => backend.getChangeMetaByHash(hash) !== null)
  // A historical view shares its backend with newer and divergent changes.
  const seen = new Set<string>(), missing = new Set(heads)
  while (missing.size && pending.length) {
    const hash = pending.pop()!
    if (seen.has(hash)) continue
    seen.add(hash)
    if (missing.delete(hash) && missing.size === 0) return true
    pending.push(...(backend.getChangeMetaByHash(hash)?.deps ?? []))
  }
  return missing.size === 0
}

export async function workspaceSourceCovers(doc: WorkspaceDocumentV2, source: string[], heads: string[]): Promise<boolean> {
  if (heads.every(head => source.includes(head))) return true
  if (typeof window === "undefined") return includesWorkspaceHeads(doc, heads)
  const { coversStoredWorkspaceFrontier } = await import("./sync/workspaceDocumentWorkerClient")
  return coversStoredWorkspaceFrontier(doc.id, heads, source)
}

/** The committed journal is the only catalog source. */
export async function readWorkspaceCatalogRecords(): Promise<WorkspaceMeta[]> {
  const snapshots = await listCommittedWorkspaces()
  const missing = snapshots.filter(snapshot => snapshot.archivedAt === undefined).map(snapshot => snapshot.id)
  if (!missing.length) return snapshots
  const dates = new Map(await readLegacyWorkspaceArchiveDates(missing))
  return snapshots.map(snapshot => snapshot.archivedAt === undefined
    ? { ...snapshot, archivedAt: dates.get(snapshot.id) ?? null } : snapshot)
}

export async function readLegacyWorkspaceArchiveDates(ids: string[]): Promise<Array<[string, string | null]>> {
  if (typeof window === "undefined") {
    const { readWorkspaceBasisSnapshot } = await import("./storageJournal")
    return Promise.all(ids.map(async id => [id, (await readWorkspaceBasisSnapshot(id))?.archivedAt ?? null]))
  }
  const { readWorkspaceArchiveDatesInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  return readWorkspaceArchiveDatesInWorker(ids)
}
