import { readArchiveIndex, type ArchiveObjectStore, type ArchiveIndexRoot, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { sha256Base64Url } from "@meta-uber/mesh-identity"

export type HistoryCatalogue = { context: ArchiveTreeContext; root: ArchiveIndexRoot }

/** Peers prove the local original remains present in the archive when adopting a baseline. */
export async function archiveContainsHead(catalogue: HistoryCatalogue, hash: string, read: ArchiveObjectStore["read"]): Promise<boolean> {
  const key = `change/${hash}`
  const { entries } = await readArchiveIndex(catalogue.context, catalogue.root, {
    read, async write() { throw new Error("Archive proofs are read only") },
  }, { prefix: key, limit: 1 })
  const entry = entries.find(entry => entry.key === key)
  if (!entry) return false
  const bytes = await read(entry.objectId, 64 * 1024,
    { ...catalogue.context, objectKind: "record", partIndex: 0, partCount: 1 })
  return bytes !== undefined && await sha256Base64Url(bytes) === entry.objectId
}
