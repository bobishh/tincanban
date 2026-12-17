import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2, Heads } from "./domain/model"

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
  const { coversStoredWorkspaceFrontier } = await import("./runtime/workspaceDocumentWorkerClient")
  return coversStoredWorkspaceFrontier(doc.id, heads, source)
}
