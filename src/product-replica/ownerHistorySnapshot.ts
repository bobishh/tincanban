import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { decodeBlindBytes, encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { parseWireHistoryBaseline, type HistoryBaselineFetchPort, type WireHistoryBaseline } from "./historyBaselineReceiver"
import { capturePeerHistoryBackup, openPeerHistoryBackupEntry, readPeerHistoryBackupBasis } from "./peerHistoryBackup"
import { readPeerHistoryProofs } from "./peerHistoryProofs"
import type { BlindReplicaConfig } from "./config"

export type OwnerHistorySnapshot = {
  signedJson: string
  document: string
  proofs: Array<{ objectId: string; bytes: string }>
}
export type WorkspaceHistorySnapshot = OwnerHistorySnapshot | WireHistoryBaseline
type ArchiveHistoryReference = { kind: "archive-reference"; signedJson: string }
export type StorageHistorySnapshot = WorkspaceHistorySnapshot | ArchiveHistoryReference
const encoded = /^[A-Za-z0-9_-]+$/
const objectIdPattern = /^[A-Za-z0-9_-]{43}$/
const maximumArchiveBytes = 16 * 1024 * 1024
const decoder = new TextDecoder("utf-8", { fatal: true })

function isBase64(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length <= Math.ceil(maximum * 4 / 3) && encoded.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function readProof(value: unknown): OwnerHistorySnapshot["proofs"][number] {
  if (!isRecord(value) || Object.keys(value).length !== 2 || typeof value.objectId !== "string" ||
      !objectIdPattern.test(value.objectId) || !isBase64(value.bytes, 64 * 1024)) {
    throw new Error("Invalid storage snapshot archive proof")
  }
  return { objectId: value.objectId, bytes: value.bytes }
}

export function parseOwnerHistorySnapshot(value: unknown): OwnerHistorySnapshot {
  if (!isRecord(value) || Object.keys(value).length !== 3 || !isBase64(value.signedJson, 256 * 1024) ||
      !isBase64(value.document, maximumArchiveBytes) || !Array.isArray(value.proofs) || !value.proofs.length ||
      value.proofs.length > 16_384) throw new Error("Storage snapshot has no valid owner history proof")
  const proofs: OwnerHistorySnapshot["proofs"] = []
  const seen = new Set<string>()
  let length = value.document.length + value.signedJson.length
  for (const entry of value.proofs as unknown[]) {
    const proof = readProof(entry)
    if (seen.has(proof.objectId)) throw new Error("Duplicate storage snapshot archive proof")
    length += proof.bytes.length
    if (length > Math.ceil(maximumArchiveBytes * 4 / 3)) throw new Error("Owner history proof exceeds the storage snapshot limit")
    seen.add(proof.objectId)
    proofs.push(proof)
  }
  return { signedJson: value.signedJson, document: value.document, proofs }
}

export function parseWorkspaceHistorySnapshot(value: unknown): WorkspaceHistorySnapshot {
  return isRecord(value) && Object.hasOwn(value, "basis") ? parseWireHistoryBaseline(value) : parseOwnerHistorySnapshot(value)
}

export function parseStorageHistorySnapshot(value: unknown): StorageHistorySnapshot {
  if (!isRecord(value) || value.kind !== "archive-reference") return parseWorkspaceHistorySnapshot(value)
  if (Object.keys(value).length !== 2 || !isBase64(value.signedJson, 256 * 1024)) {
    throw new Error("Storage snapshot history reference is invalid")
  }
  return { kind: "archive-reference", signedJson: value.signedJson }
}

/** A referenced basis is resolved in the same scope before normal Owner verification. */
export async function resolveOwnerHistorySnapshot(wire: OwnerHistorySnapshot | ArchiveHistoryReference, archive: unknown,
  config: BlindReplicaConfig | undefined, fetch: HistoryBaselineFetchPort | undefined, ensureCurrent: () => void): Promise<OwnerHistorySnapshot> {
  if (!("kind" in wire)) return wire
  const { baselineId, workspaceId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  if (!fetch || !config || config.workspaceId !== workspaceId) throw new Error("History reference requires its workspace storage connection")
  if (historyEpoch === undefined) throw new Error("History reference has no signed epoch")
  const route = capturePeerHistoryBackup(archive, workspaceId, baselineId, historyEpoch)
  const entry = route.entries[0]!
  const maximumProofBytes = maximumArchiveBytes - entry.baseline.documentLength - decodeBlindBytes(wire.signedJson).length
  if (maximumProofBytes <= 0) throw new Error("Owner history proof exceeds the storage snapshot limit")
  ensureCurrent()
  const store = await openPeerHistoryBackupEntry(entry, config, route.keyEpoch, fetch)
  const { signedJson, document } = await readPeerHistoryBackupBasis(entry.baseline, entry.root.context, store)
  if (encodeBlindBytes(signedJson) !== wire.signedJson) throw new Error("History reference differs from the original signature")
  const { objects } = await readPeerHistoryProofs(signedJson, { ensureCurrent: fetch.ensureCurrent,
    read: async (id, binding) => binding && store.read(id, 64 * 1024, binding) }, ensureCurrent, maximumProofBytes)
  return captureOwnerHistorySnapshot({ signedJson, document,
    peerProofs: { objects: [...objects].map(([objectId, bytes]) => ({ objectId, bytes })) } })
}

export function ownerHistorySnapshotRouting(wire: Pick<OwnerHistorySnapshot, "signedJson">) {
  const { payload } = JSON.parse(decoder.decode(decodeBlindBytes(wire.signedJson))) as {
    payload?: { baselineId?: unknown; workspaceId?: unknown; historyEpoch?: unknown }
  }
  if (typeof payload?.baselineId !== "string" || !objectIdPattern.test(payload.baselineId) ||
      typeof payload.workspaceId !== "string" || !payload.workspaceId || payload.workspaceId.length > 256) {
    throw new Error("Storage snapshot history does not identify a workspace and baseline")
  }
  const { baselineId, workspaceId, historyEpoch } = payload
  const epoch = typeof historyEpoch === "number" && Number.isSafeInteger(historyEpoch) && historyEpoch > 0 ? historyEpoch : undefined
  return { workspaceId, baselineId, historyEpoch: epoch }
}

export function captureOwnerHistorySnapshot(evidence: { signedJson: Uint8Array; document: Uint8Array;
  peerProofs: { objects: Array<{ objectId: string; bytes: Uint8Array }> } }): OwnerHistorySnapshot {
  return parseOwnerHistorySnapshot({ signedJson: encodeBlindBytes(evidence.signedJson),
    document: encodeBlindBytes(evidence.document),
    proofs: evidence.peerProofs.objects.map(proof => ({ objectId: proof.objectId, bytes: encodeBlindBytes(proof.bytes) })) })
}

/** Storage carries the same signed baseline and content proof as an authenticated peer. */
export function verifyOwnerHistorySnapshot(wire: OwnerHistorySnapshot, workspaceId: string, authority: unknown,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined, guard: () => void): WasmVerifiedReceivedHistoryBaseline {
  if (ownerHistorySnapshotRouting(wire).workspaceId !== workspaceId || !authority) {
    throw new Error("Storage snapshot history differs from the admitted workspace")
  }
  guard()
  const signed = decodeBlindBytes(wire.signedJson), document = decodeBlindBytes(wire.document)
  const proofs = new Map(wire.proofs.map(proof => [proof.objectId, decodeBlindBytes(proof.bytes)]))
  return previous
    ? WasmStateCore.verifyOwnerAttestedPeerHistoryBaselineFromParent(signed, document, authority, previous, proofs, guard)
    : WasmStateCore.verifyOwnerAttestedPeerHistoryBaseline(signed, document, authority, proofs, guard)
}
