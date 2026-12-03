import { sha256Base64Url } from "@meta-uber/mesh-identity"
import { MAX_ARCHIVE_PART_BYTES, type ArchiveObjectStore, type ArchiveTreeContext } from "@meta-uber/mesh-replication/history-archive"
import { captureArchiveLocatorRoot, createLocatedArchiveStore, type ArchiveLocatorReader, type ArchiveLocatorRoot } from "@meta-uber/mesh-replication/history-archive-locators"
import { openArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { openWithReplicaContentKeys } from "../domain/replicaContentKeys"
import type { BlindReplicaConfig } from "./config"

const maxDocumentBytes = 256 * 1024 * 1024
const maxSignedBytes = MAX_ARCHIVE_PART_BYTES

export type PeerHistoryBackupBasis = { signedId: string; documentLength: number; documentParts: string[] }
export type PeerHistoryBackupEntry = { baselineId: string; root: ArchiveLocatorRoot; baseline: PeerHistoryBackupBasis }
export type PeerHistoryBackup = { version: 1; keyEpoch: number; entries: PeerHistoryBackupEntry[] }

function signedBinding(context: ArchiveTreeContext) {
  return { ...context, indexId: "retained-baseline-signature", objectKind: "part" as const, partIndex: 0, partCount: 1 }
}

function documentBinding(context: ArchiveTreeContext, partIndex: number, partCount: number) {
  return { ...context, indexId: "retained-baseline-document", objectKind: "part" as const, partIndex, partCount }
}

export async function preparePeerHistoryBackupBasis(source: { signedJson: Uint8Array; document: Uint8Array }, context: ArchiveTreeContext,
  stage?: (id: string, binding: ReturnType<typeof signedBinding>, bytes: Uint8Array) => Promise<void>): Promise<PeerHistoryBackupBasis> {
  const { signedJson, document } = source
  if (!signedJson.length || signedJson.length > maxSignedBytes || !document.length || document.length > maxDocumentBytes) {
    throw new Error("History backup basis exceeds its bounds")
  }
  const signedId = await sha256Base64Url(signedJson)
  const documentParts: string[] = []
  const partCount = Math.ceil(document.length / MAX_ARCHIVE_PART_BYTES)
  await stage?.(signedId, signedBinding(context), signedJson)
  for (let partIndex = 0; partIndex < partCount; partIndex++) {
    const start = partIndex * MAX_ARCHIVE_PART_BYTES
    const bytes = document.subarray(start, start + MAX_ARCHIVE_PART_BYTES)
    const id = await sha256Base64Url(bytes)
    documentParts.push(id)
    await stage?.(id, documentBinding(context, partIndex, partCount), bytes)
  }
  return { signedId, documentLength: document.length, documentParts }
}

export async function readPeerHistoryBackupBasis(basis: PeerHistoryBackupBasis, context: ArchiveTreeContext, store: ArchiveObjectStore) {
  const signedJson = await store.read(basis.signedId, maxSignedBytes, signedBinding(context))
  if (!signedJson) throw new Error("Stored history signature is incomplete")
  const document = new Uint8Array(basis.documentLength)
  const partCount = basis.documentParts.length
  for (let partIndex = 0; partIndex < partCount; partIndex++) {
    const start = partIndex * MAX_ARCHIVE_PART_BYTES
    const expected = Math.min(MAX_ARCHIVE_PART_BYTES, basis.documentLength - start)
    const bytes = await store.read(basis.documentParts[partIndex]!, expected, documentBinding(context, partIndex, partCount))
    if (!bytes || bytes.length !== expected) throw new Error("Stored history document is incomplete")
    document.set(bytes, start)
  }
  return { signedJson, document }
}

/** Use the advertised key epoch only after it authenticates the located root. */
export async function openPeerHistoryBackupEntry(entry: PeerHistoryBackupEntry, config: BlindReplicaConfig, keyEpoch: number, fetch: ArchiveLocatorReader) {
  const { root } = entry
  await fetch.ensureCurrent()
  const ciphertext = await fetch.download(root.root.ciphertextId)
  await fetch.ensureCurrent()
  return openWithReplicaContentKeys(config, keyEpoch, async contentKey => {
    const key = decodeBlindBytes(contentKey)
    const scope = { scopeId: config.scopeId, keyEpoch, key }
    try {
      await openArchiveObject(scope, { ...root.context, objectId: root.root.objectId,
        objectKind: "page", partIndex: 0, partCount: 1 }, root.root.ciphertextId, ciphertext)
      return createLocatedArchiveStore(scope, root, { ensureCurrent: fetch.ensureCurrent,
        download: async id => id === root.root.ciphertextId ? ciphertext : fetch.download(id) })
    } finally { key.fill(0) }
  })
}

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
export function capturePeerHistoryBackup(input: unknown, workspaceId: string, activeBaselineId: string, historyEpoch?: number): PeerHistoryBackup {
  if (!exact(input, ["version", "keyEpoch", "entries"]) || input.version !== 1 ||
    typeof input.keyEpoch !== "number" || !Number.isSafeInteger(input.keyEpoch) || input.keyEpoch < 1 ||
    !Array.isArray(input.entries) || !input.entries.length || input.entries.length > 256) throw new Error("Invalid portable history route")
  const entries = (input.entries as unknown[]).map(entry => captureBackupEntry(entry, workspaceId))
  if (entries[0]?.baselineId !== activeBaselineId || historyEpoch !== undefined && entries.length !== historyEpoch ||
    new Set(entries.map(entry => entry.baselineId)).size !== entries.length ||
    entries.some((entry, index) => entry.root.context.historyEpoch !== entries.length - index)) {
    throw new Error("Portable archive does not describe the complete history lineage")
  }
  return { version: 1, keyEpoch: input.keyEpoch, entries }
}
