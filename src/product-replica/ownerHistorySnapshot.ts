import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { WireHistoryBaseline } from "./historyBaselineReceiver"
export type OwnerHistorySnapshot = {
  signedJson: string
  document: string
  proofs: Array<{ objectId: string; bytes: string }>
}
export type WorkspaceHistorySnapshot = OwnerHistorySnapshot | WireHistoryBaseline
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
