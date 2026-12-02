import { MAX_ARCHIVE_PART_BYTES } from "@meta-uber/mesh-replication/history-archive"
import { captureArchiveLocatorRoot, type ArchiveLocatorRoot } from "@meta-uber/mesh-replication/history-archive-locators"

const maxDocumentBytes = 256 * 1024 * 1024

export type PeerHistoryBackupBasis = { signedId: string; documentLength: number; documentParts: string[] }
export type PeerHistoryBackupEntry = { baselineId: string; root: ArchiveLocatorRoot; baseline: PeerHistoryBackupBasis }
export type PeerHistoryBackup = { version: 1; keyEpoch: number; entries: PeerHistoryBackupEntry[] }

const objectIdPattern = /^[A-Za-z0-9_-]{43}$/
const objectId = (value: unknown): value is string => typeof value === "string" && objectIdPattern.test(value)
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function captureBackupBasis(input: unknown): PeerHistoryBackupBasis {
  if (!exact(input, ["signedId", "documentLength", "documentParts"]) || !objectId(input.signedId) ||
    typeof input.documentLength !== "number" || !Number.isSafeInteger(input.documentLength) ||
    input.documentLength < 1 || input.documentLength > maxDocumentBytes || !Array.isArray(input.documentParts) ||
    input.documentParts.length !== Math.ceil(input.documentLength / MAX_ARCHIVE_PART_BYTES) || !input.documentParts.every(objectId)) {
    throw new Error("Invalid portable history basis")
  }
  return { signedId: input.signedId, documentLength: input.documentLength, documentParts: [...input.documentParts] }
}

function captureBackupEntry(input: unknown, workspaceId: string): PeerHistoryBackupEntry {
  if (!exact(input, ["baselineId", "root", "baseline"]) || !objectId(input.baselineId)) throw new Error("Invalid portable history entry")
  const root = captureArchiveLocatorRoot(input.root)
  if (root.context.workspaceId !== workspaceId || root.context.indexId !== "archive-locators") {
    throw new Error("Portable archive belongs to another workspace")
  }
  return { baselineId: input.baselineId, root, baseline: captureBackupBasis(input.baseline) }
}

/** An encrypted snapshot may carry routes, but each read still verifies the original signed baseline. */
export function capturePeerHistoryBackup(input: unknown, workspaceId: string, activeBaselineId: string): PeerHistoryBackup {
  if (!exact(input, ["version", "keyEpoch", "entries"]) || input.version !== 1 ||
    typeof input.keyEpoch !== "number" || !Number.isSafeInteger(input.keyEpoch) || input.keyEpoch < 1 ||
    !Array.isArray(input.entries) || !input.entries.length || input.entries.length > 256) throw new Error("Invalid portable history route")
  const entries = (input.entries as unknown[]).map(entry => captureBackupEntry(entry, workspaceId))
  if (entries[0]?.baselineId !== activeBaselineId || new Set(entries.map(entry => entry.baselineId)).size !== entries.length ||
    entries.some((entry, index) => entry.root.context.historyEpoch !== entries.length - index)) {
    throw new Error("Portable archive does not describe the complete history lineage")
  }
  return { version: 1, keyEpoch: input.keyEpoch, entries }
}
