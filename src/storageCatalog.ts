import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2, Heads } from "./domain/model"
import { listCommittedWorkspaces, readWorkspaceBasisSnapshot } from "./storageJournal"

export type WorkspaceMeta = { id: string; title: string; updatedAt: string; archivedAt?: string | null }

export function partitionCatalog(records: WorkspaceMeta[]) {
  return {
    available: records.filter(record => !record.archivedAt),
    archived: records.filter(record => Boolean(record.archivedAt)),
  }
}

export function includesWorkspaceHeads(doc: Automerge.Doc<WorkspaceDocumentV2>, heads: Heads): boolean {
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

/** The committed journal is the only catalog source. */
export async function readWorkspaceCatalogRecords(): Promise<WorkspaceMeta[]> {
  const snapshots = await listCommittedWorkspaces()
  return Promise.all(snapshots.map(async snapshot => ({ ...snapshot,
    archivedAt: snapshot.archivedAt === undefined
      ? (await readWorkspaceBasisSnapshot(snapshot.id))?.archivedAt ?? null : snapshot.archivedAt,
  })))
}
