import type { StoredReceivedHistoryBaseline } from "../storageJournal"

type StoredPeerHistoryProofs = { version: 1; objects: Array<{ objectId: string; bytes: Uint8Array }> }
export function readStoredPeerHistoryProofs(stored: StoredReceivedHistoryBaseline): Map<string, Uint8Array> {
  const evidence = (stored as StoredReceivedHistoryBaseline & { peerProofs?: StoredPeerHistoryProofs }).peerProofs
  if (!evidence || evidence.version !== 1 || !Array.isArray(evidence.objects) || evidence.objects.length > 16_384) {
    throw new Error("Saved peer history proof set is missing or unsupported")
  }
  const objects = new Map<string, Uint8Array>()
  let bytes = 0
  for (const record of evidence.objects) {
    if (!record || typeof record.objectId !== "string" || !(record.bytes instanceof Uint8Array) || objects.has(record.objectId)) {
      throw new Error("Saved peer history proof set is malformed")
    }
    bytes += record.bytes.length
    if (bytes > 64 * 1024 * 1024) throw new Error("Saved peer history proof set exceeds its byte bound")
    objects.set(record.objectId, record.bytes)
  }
  return objects
}
