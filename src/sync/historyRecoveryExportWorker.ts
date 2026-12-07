import { canonicalizeJson, toBase64Url } from "../domain/identityCrypto"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import { createHistoryRecoveryFileWriter } from "./historyRecoveryFile"
import { exportHistoryRecoveryArchive, type HistoryRecoveryArchiveSource,
  type HistoryRecoveryEvidencePart, type HistoryRecoveryManifest } from "./historyRecoveryArchive"
import { createWorkspaceHistoryRecoveryEvidence } from "./workspaceHistoryRecoveryEvidence"
import { createPeerHistoryRecoveryEvidence } from "./peerHistoryRecovery"
import { missingHistoryBaselineParents, workspacePeerHistoryRecoveryLineage } from "./workspacePeerHistoryLineage"
import type { PeerHistoryBaselineDescriptor } from "./workspaceSetHistory"

export type RecoveryExportEvidence = HistoryRecoveryEvidencePart |
  { kind: "binary-evidence"; category: string; id: string; partIndex: number; partCount: number; bytes: Uint8Array } |
  { kind: "json-evidence"; category: string; id: string; value: unknown }
export type RecoveryExportInput = Parameters<typeof createHistoryRecoveryFileWriter>[0] & {
  sources: HistoryRecoveryArchiveSource[]
  sourceRevision: string
  personId: string
  trustedScopeAuthority: unknown
}
export type RecoveryExportResult = { file: Blob; manifest: HistoryRecoveryManifest }
type BridgeResults = {
  current: undefined
  evidence: RecoveryExportEvidence | undefined
  download: EncryptedArchiveObject | undefined
  peer: Uint8Array | undefined
  peerBaseline: PeerHistoryBaselineDescriptor | undefined
  peerDocument: Uint8Array | undefined
  missingAttachments: string[]
  finalize: undefined
}
export type RecoveryExportCall = { kind: "current" } | { kind: "evidence" } |
  { kind: "download"; sourceId: string; ciphertextId: string } |
  { kind: "peer"; baselineId: string; objectId: string; binding: ArchiveObjectReadBinding } |
  { kind: "peerBaseline"; baselineId: string } | { kind: "peerDocument"; descriptor: PeerHistoryBaselineDescriptor } |
  { kind: "missingAttachments" } | { kind: "finalize" }
export type RecoveryExportValue = BridgeResults[keyof BridgeResults]
export type RecoveryExportWorkerRequest = { kind: "export-workspace-recovery"; input: RecoveryExportInput } |
  { kind: "bridge-reply"; id: number; value: RecoveryExportValue } | { kind: "bridge-error"; id: number; error: string }
export type RecoveryExportWorkerReply = { kind: "bridge-call"; id: number; call: RecoveryExportCall } |
  { kind: "complete"; result: RecoveryExportResult } | { kind: "error"; error: string }

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<RecoveryExportWorkerRequest>) => void) | null
  postMessage(message: RecoveryExportWorkerReply): void
}
const pending = new Map<number, { resolve(value: RecoveryExportValue): void; reject(error: Error): void }>()
let nextCall = 0

function bridge<Call extends RecoveryExportCall>(call: Call): Promise<BridgeResults[Call["kind"]]> {
  return new Promise<RecoveryExportValue>((resolve, reject) => {
    const id = ++nextCall
    pending.set(id, { resolve, reject })
    scope.postMessage({ kind: "bridge-call", id, call })
  }) as Promise<BridgeResults[Call["kind"]]>
}

function* encodeEvidence(input: RecoveryExportEvidence): Generator<HistoryRecoveryEvidencePart> {
  if (input.kind === "local-evidence-part") { yield input; return }
  const { category, id } = input
  if (input.kind === "binary-evidence") {
    yield { kind: "local-evidence-part", category, id, partIndex: input.partIndex, partCount: input.partCount, data: toBase64Url(input.bytes) }
    return
  }
  const bytes = new TextEncoder().encode(canonicalizeJson(input.value))
  const size = 256 * 1024, partCount = Math.max(1, Math.ceil(bytes.length / size))
  try {
    for (let partIndex = 0; partIndex < partCount; partIndex++) yield {
      kind: "local-evidence-part", category, id, partIndex, partCount,
      data: toBase64Url(bytes.subarray(partIndex * size, (partIndex + 1) * size)),
    }
  } finally { bytes.fill(0) }
}

async function* evidence(): AsyncGenerator<HistoryRecoveryEvidencePart> {
  for (;;) {
    const part = await bridge({ kind: "evidence" })
    if (!part) return
    try { yield* encodeEvidence(part) }
    finally { if (part.kind === "binary-evidence") part.bytes.fill(0) }
  }
}

async function createBackup(input: RecoveryExportInput): Promise<RecoveryExportResult> {
  const writer = await createHistoryRecoveryFileWriter(input).finally(() => input.seed.fill(0))
  const source = await createWorkspaceHistoryRecoveryEvidence(input.workspaceId, () => {})
  if (source.revision !== input.sourceRevision) throw new Error("Workspace changed during private recovery export; retry when changes settle")
  const peerArchive = await readPeerArchive(input)
  let missingAttachments: string[] = []
  const parts = async function* () {
    yield* source.evidence
    yield* peerArchive.evidence
    yield* evidence()
    missingAttachments = await bridge({ kind: "missingAttachments" })
  }
  const manifest = await exportHistoryRecoveryArchive(input.workspaceId, input.sources, {
    ensureCurrent: () => bridge({ kind: "current" }),
    write: record => writer.write(record),
    download: (source, ciphertextId) => bridge({ kind: "download", sourceId: source.id, ciphertextId }),
    evidence: parts(),
    unavailableAttachments: () => missingAttachments,
    unavailablePeerObjects: peerArchive.missingObjects,
  })
  await bridge({ kind: "finalize" })
  return { file: await writer.finish(), manifest }
}

async function readPeerArchive(input: RecoveryExportInput) {
  const { initializePolicyBrowserRuntime } = await import("../iroh")
  await initializePolicyBrowserRuntime()
  const guard = () => bridge({ kind: "current" })
  const lineage = await workspacePeerHistoryRecoveryLineage({
    personId: input.personId, workspaceId: input.workspaceId, trustedScopeAuthority: input.trustedScopeAuthority,
    ensureCurrent: () => {}, guard,
    readObject: (_, baselineId, objectId, binding) => bridge({ kind: "peer", baselineId, objectId, binding }),
    readBaseline: (_, baselineId) => bridge({ kind: "peerBaseline", baselineId }),
    readDocument: (_, descriptor) => bridge({ kind: "peerDocument", descriptor }),
  })
  const archived = input.sources.map(source => ({
    workspaceId: source.workspaceId, baselineId: historyBaselineId(source.signedJson), signedJson: source.signedJson,
  }))
  const missingParents = missingHistoryBaselineParents([...archived, ...lineage.sources], input.workspaceId)
  return createPeerHistoryRecoveryEvidence(lineage.sources, guard, missingParents)
}

function historyBaselineId(signedJson: Uint8Array): string {
  const value = (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(signedJson)) as {
    payload?: { baselineId?: unknown }
  }).payload?.baselineId
  if (typeof value !== "string") throw new Error("Archived history source has no baseline identity")
  return value
}

scope.onmessage = ({ data }) => {
  if (data.kind === "export-workspace-recovery") {
    void createBackup(data.input).then(result => scope.postMessage({ kind: "complete", result }),
      cause => scope.postMessage({ kind: "error", error: cause instanceof Error ? cause.message : String(cause) }))
    return
  }
  const request = pending.get(data.id)
  pending.delete(data.id)
  if (data.kind === "bridge-error") request?.reject(new Error(data.error))
  else request?.resolve(data.value)
}
