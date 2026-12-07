import { defaultStorage } from "../storage"
import { checkArchivedCoverageInWorker } from "./workspaceDocumentWorkerClient"
import type { BlindReplicaConfig } from "../product-replica/config"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"

type ArchiveCoverageInput = { bytes: Uint8Array; offeredEpoch?: number } | { hashes: readonly string[] }
type LegacyArchiveCoordinates = Pick<BlindReplicaConfig, "origin" | "scopeId" | "servicePublicKey" | "policyRevision" | "keyEpoch">
export type DownloadLegacyArchiveObject = (source: LegacyArchiveCoordinates, id: string) => Promise<EncryptedArchiveObject>
export type ArchiveCoverageDownload = { source: LegacyArchiveCoordinates; id: string }
export type ArchiveCoverageDownloadReply = { object: EncryptedArchiveObject } | { error: string }
export type ArchivedStorageCoverageRequest = { kind: "archived-storage-coverage"; workspaceId: string; personId: string;
  baselineId: string; input: ArchiveCoverageInput; download?: MessagePort }

/** A storage cursor can still contain snapshots of changes already in the current local archive. */
export function isArchivedStorageSnapshot(workspaceId: string, personId: string, bytes: Uint8Array, guard: () => void,
  download?: DownloadLegacyArchiveObject): Promise<boolean> {
  return checkLocalArchive(workspaceId, personId, { bytes }, guard, download)
}

/** An untrusted offered epoch selects the check. Only the verified local archive can cover the snapshot. */
export function isArchivedOlderStorageSnapshot(workspaceId: string, personId: string, bytes: Uint8Array, offeredEpoch: number,
  guard: () => void, download?: DownloadLegacyArchiveObject): Promise<boolean> {
  return checkLocalArchive(workspaceId, personId, { bytes, offeredEpoch }, guard, download)
}

/** Old transport deltas can advance the cursor only when every supplied change and head is retained. */
export function isArchivedStorageDelta(workspaceId: string, personId: string, hashes: readonly string[], guard: () => void,
  download?: DownloadLegacyArchiveObject): Promise<boolean> {
  return checkLocalArchive(workspaceId, personId, { hashes }, guard, download)
}

async function checkLocalArchive(workspaceId: string, personId: string, input: ArchiveCoverageInput, guard: () => void,
  download?: DownloadLegacyArchiveObject) {
  guard()
  const baselineId = await defaultStorage.readWorkspaceBaselineId(workspaceId)
  guard()
  if (!baselineId) return false
  const request = { kind: "archived-storage-coverage", workspaceId, personId, baselineId, input } as const
  const covered = await verifyCoverage(request, guard, download)
  guard()
  if (await defaultStorage.readWorkspaceBaselineId(workspaceId) !== baselineId) {
    throw new Error("Local board checkpoint changed during storage sync")
  }
  guard()
  return covered
}

async function verifyCoverage(request: ArchivedStorageCoverageRequest, guard: () => void, download?: DownloadLegacyArchiveObject) {
  if (typeof window === "undefined") {
    const { verifyArchivedStorageCoverage } = await import("./archivedSnapshotCoverageWorkerOperation")
    return verifyArchivedStorageCoverage(request, download, guard)
  }
  return checkArchivedCoverageInWorker(request, download && (async (source, id) => {
    guard()
    const object = await download(source, id)
    guard()
    return object
  }))
}
