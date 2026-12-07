import { readArchiveIndex, type ArchiveObjectStore, type ArchiveIndexRoot, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { sha256Base64Url } from "../domain/identity"

export type HistoryCatalogue = { context: ArchiveTreeContext; root: ArchiveIndexRoot }

async function findArchivedChange(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]) {
  const key = `change/${hash}`
  const { entries } = await readArchiveIndex(catalogue.context, catalogue.root, {
    read, async write() { throw new Error("Archive proofs are read only") },
  }, { prefix: key, limit: 1 })
  return entries.find(entry => entry.key === key)
}

/** Peers prove the local original remains present in the archive when adopting a baseline. */
export async function archiveContainsHead(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  return Boolean(await findArchivedChange(catalogue, hash, read))
}

/** Advancing a storage cursor without admission requires the original admitted decision. */
export async function archiveContainsAdmittedChange(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  const entry = await findArchivedChange(catalogue, hash, read)
  if (!entry) return false
  const limit = 256 * 1024
  const bytes = await read(entry.objectId, limit, { ...catalogue.context, objectKind: "record", partIndex: 0, partCount: 1 })
  if (!bytes || bytes.length > limit || await sha256Base64Url(bytes) !== entry.objectId) return false
  const change = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
    kind: string; version: number; hash: string; workspaceId: string; historyEpoch: number; observation?: { type: string }
  }
  return change.kind === "workspace-history-archive-record" && change.version === 1 && change.hash === hash &&
    change.workspaceId === catalogue.context.workspaceId && change.historyEpoch === catalogue.context.historyEpoch &&
    change.observation?.type === "admitted"
}
