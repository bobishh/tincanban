import { inspectWorkspaceDocument } from "./workspaceDocumentInspection"
import type { ArchiveObjectStore } from "@meta-uber/mesh-replication/history-archive"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { defaultStorage } from "../storage"
import { readPeerHistoryRecoveryObject } from "./workspacePeerHistoryRecoveryObjects"
import { archiveContainsAdmittedChange, type HistoryCatalogue } from "./archiveCatalogueCoverage"
import type { ArchivedStorageCoverageRequest, ArchiveCoverageDownload,
  ArchiveCoverageDownloadReply, DownloadLegacyArchiveObject } from "./archivedSnapshotCoverage"
import { createLegacyArchiveSourceReader } from "./peerHistoryStorage"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"

type LegacyArchiveReader = ReturnType<typeof createLegacyArchiveSourceReader>
type Checkpoint = { workspaceId: string; baselineId: string; genesisHash: string; historyEpoch: number; admittedHeads: string[]; archive: HistoryCatalogue;
  previousBaselineId: string | null; scopeAuthority?: { genesis: unknown } }

export async function verifyArchivedStorageCoverage({ workspaceId, personId, baselineId, input }: ArchivedStorageCoverageRequest,
  download?: DownloadLegacyArchiveObject, guard: () => void = () => {}) {
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(workspaceId, guard)
  const basis = cached ?? await reverifyActiveHistoryForWorkspace(workspaceId, personId, guard)
  if (!basis) throw new Error("Local board checkpoint changed during storage sync")
  try {
    const { payload } = basis.envelope() as { payload: Checkpoint }
    if (payload.workspaceId !== workspaceId || payload.baselineId !== baselineId) {
      throw new Error("Local board checkpoint changed during storage sync")
    }
    const hashes = await archivedFrontier(payload, input)
    if (!hashes) return false
    const readSaved = download && createLegacyArchiveSourceReader(personId, workspaceId, guard, async () => { guard() }, download)
    const covered = await archiveCoversHashes(basis, payload, hashes, personId, guard, readSaved)
    if (await defaultStorage.readWorkspaceBaselineId(workspaceId) !== baselineId) {
      throw new Error("Local board checkpoint changed during storage sync")
    }
    if ("bytes" in input && !covered) throw new Error("Storage contains an edit outside this board's archived history")
    return covered
  } finally { if (!cached) basis.free() }
}

async function archivedFrontier(checkpoint: Checkpoint, input: ArchivedStorageCoverageRequest["input"]) {
  if ("hashes" in input) return input.hashes
  const { bytes, offeredEpoch } = input
  if (offeredEpoch !== undefined && offeredEpoch >= checkpoint.historyEpoch) return
  const heads = await inspectWorkspaceDocument({ kind: "archive-frontier", bytes, genesisHash: checkpoint.genesisHash }) as string[] | undefined
  if (!heads && offeredEpoch !== undefined) throw new Error("Older storage snapshot does not match the archived history")
  return heads
}

export function connectArchivedStorageDownload(port: MessagePort): DownloadLegacyArchiveObject {
  return async (source, id) => {
    const channel = new MessageChannel()
    const { origin, servicePublicKey, scopeId, policyRevision, keyEpoch } = source
    try {
      return await new Promise((resolve, reject) => {
        channel.port1.onmessage = ({ data }: MessageEvent<ArchiveCoverageDownloadReply>) => {
          if ("error" in data) reject(new Error(data.error))
          else resolve(data.object)
        }
        channel.port1.onmessageerror = () => reject(new Error("Archived storage object could not be decoded"))
        port.postMessage({ source: { origin, servicePublicKey, scopeId, policyRevision, keyEpoch }, id } satisfies ArchiveCoverageDownload,
          [channel.port2])
      })
    } finally { channel.port1.close(); channel.port2.close() }
  }
}

async function archiveCoversHashes(basis: WasmVerifiedReceivedHistoryBaseline, checkpoint: Checkpoint, hashes: readonly string[],
  personId: string, guard: () => void, readSaved?: LegacyArchiveReader) {
  const missing = new Set(hashes)
  const retained = basis.plaintextObjects() as Map<string, Uint8Array>
  let legacy: ReturnType<LegacyArchiveReader> | undefined
  await checkCatalogue(checkpoint, missing, async (id, _limit, binding) => {
    const local = retained.get(id) ?? await readPeerHistoryRecoveryObject(personId, checkpoint.workspaceId, checkpoint.baselineId, id, guard)
    if (local || !binding || !readSaved) return local
    return (await (legacy ??= readSaved(checkpoint.baselineId)))?.read(id, binding)
  }, guard)
  if (!missing.size || !checkpoint.previousBaselineId || !checkpoint.scopeAuthority) return !missing.size
  const { workspacePeerHistoryRecoveryLineage } = await import("./workspacePeerHistoryLineage")
  const trustedScopeAuthority = { genesis: checkpoint.scopeAuthority.genesis, grants: [], grantIssuers: [], revocations: [],
    controlTransfers: [], successionTransfers: [] }
  const lineage = await workspacePeerHistoryRecoveryLineage({ workspaceId: checkpoint.workspaceId, personId,
    trustedScopeAuthority, ensureCurrent: guard, guard, activeBaselineId: checkpoint.baselineId, readSaved })
  const sources = new Map(lineage.sources.map(source => [source.baselineId, source]))
  let parentId = checkpoint.previousBaselineId
  for (let depth = 1; parentId && missing.size && depth < 256; depth++) {
    const source = sources.get(parentId)
    if (!source) return false
    const { payload } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as { payload: Checkpoint }
    await checkCatalogue(payload, missing, async (id, _limit, binding) => binding && source.read(id, binding), guard)
    parentId = payload.previousBaselineId ?? ""
  }
  return !missing.size
}

async function checkCatalogue(checkpoint: Checkpoint, missing: Set<string>, read: ArchiveObjectStore["read"], guard: () => void) {
  // A verified checkpoint also attests its own compact document, before any later edits.
  const admittedHeads = new Set([checkpoint.genesisHash, ...checkpoint.admittedHeads])
  for (const hash of missing) {
    guard()
    if (admittedHeads.has(hash) || await archiveContainsAdmittedChange(checkpoint.archive, hash, read)) missing.delete(hash)
  }
}
