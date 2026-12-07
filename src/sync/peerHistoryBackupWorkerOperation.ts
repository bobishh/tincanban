import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { HistoryPreparationRemote } from "@meta-uber/mesh-replication/history-preparation-journal"
import type { BlindReplicaConfig } from "../product-replica/config"
import { legacyHistoryReader, legacyHistoryUsesReplica, parseWireHistoryBaseline, resolveOwnerHistorySnapshot,
  verifyOwnerHistorySnapshot, type PeerHistoryBackup, type WorkspaceHistorySnapshot } from "../product-replica"
import { createReceivedHistoryBaselineRepository, readOwnerHistorySnapshot } from "./receivedHistoryBaselineRepository"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { peerStore } from "./peerStore"
import { storeWorkspaceHistoryLineage } from "./peerHistoryStorage"
import { callHistoryWorkerHost } from "./peerHistoryArchiveWorkerContract"

export type RustyHistoryBackupSource = { personId: string; config: BlindReplicaConfig; activeBaselineId: string }
export type RustyHistoryBackupStorage = HistoryPreparationRemote & {
  prepare(): Promise<unknown>
  guard(): Promise<void>
  download(source: BlindReplicaConfig, id: string): Promise<EncryptedArchiveObject>
}
type Operation = keyof RustyHistoryBackupStorage
export type RustyHistoryBackupCall = { [K in Operation]: { kind: K; args: Parameters<RustyHistoryBackupStorage[K]> } }[Operation]
export type RustyHistoryBackupRequest = RustyHistoryBackupSource & { kind: "rusty-history-backup"; storage: MessagePort }
export type RustyHistoryBackupResult = { rustyHistoryBackup: PeerHistoryBackup | undefined }
export type RustyHistorySnapshotRequest = RustyHistoryBackupSource & { kind: "rusty-history-snapshot"; storage: MessagePort }
export type RustyHistorySnapshotResult = { rustyHistorySnapshot: WorkspaceHistorySnapshot }
export type RustyHistorySnapshotStorage = Pick<RustyHistoryBackupStorage, "download" | "guard">

export async function prepareRustyHistoryBackup({ personId, config, activeBaselineId }: RustyHistoryBackupSource,
  storage: RustyHistoryBackupStorage): Promise<RustyHistoryBackupResult> {
  await storage.guard()
  // Preparation writes are isolated under the captured scope and baseline. The window guards network access and publication.
  const ensureCurrent = () => {}
  const evidence = await createReceivedHistoryBaselineRepository(config.workspaceId, ensureCurrent).readActive()
  if (!evidence || evidence.baselineId !== activeBaselineId || !needsBackup(evidence, config)) {
    return { rustyHistoryBackup: undefined }
  }
  const trustedScopeAuthority = await storage.prepare()
  const archive = await storeWorkspaceHistoryLineage({ personId, config, activeBaselineId, trustedScopeAuthority,
    ensureCurrent, guard: storage.guard, remote: storage, download: storage.download })
  return { rustyHistoryBackup: archive }
}

function needsBackup(evidence: { peerProofs?: unknown; wire?: unknown }, config: BlindReplicaConfig) {
  return Boolean(evidence.peerProofs) ||
    evidence.wire !== undefined && !legacyHistoryUsesReplica(parseWireHistoryBaseline(evidence.wire), config)
}

/** Reconstruct the outgoing basis from its exact saved proof and this connection's confirmed archive. */
export async function prepareRustyHistorySnapshot({ personId, config, activeBaselineId }: RustyHistoryBackupSource,
  storage: RustyHistorySnapshotStorage): Promise<RustyHistorySnapshotResult> {
  await storage.guard()
  const ensureCurrent = () => {}
  const { workspaceId } = config
  const wire = await readOwnerHistorySnapshot(workspaceId, ensureCurrent, activeBaselineId)
  if (!wire) throw new Error("Local history proof is unavailable for storage backup")
  if (!("basis" in wire)) return { rustyHistorySnapshot: wire }
  if (legacyHistoryUsesReplica(wire, config)) {
    legacyHistoryReader(wire, config)
    return { rustyHistorySnapshot: wire }
  }
  const archive = await createPeerHistoryBackupRepository(personId, config, ensureCurrent).read(activeBaselineId)
  if (!archive) throw new Error("Confirm the archived history on this Rusty before publishing the board")
  const snapshot = await resolveOwnerHistorySnapshot({ kind: "archive-reference", signedJson: wire.signedJson },
    archive, config, { download: id => storage.download(config, id), ensureCurrent: storage.guard }, ensureCurrent)
  const scope = (await peerStore.getWorkspaceAuthority(workspaceId))?.scopeAuthoritySnapshot
  verifyOwnerHistorySnapshot(snapshot, workspaceId, scope, undefined, ensureCurrent).free()
  return { rustyHistorySnapshot: snapshot }
}

export function connectRustyHistoryBackupStorage(port: MessagePort): RustyHistoryBackupStorage {
  function call<K extends Operation>(kind: K, ...args: Parameters<RustyHistoryBackupStorage[K]>):
    Promise<Awaited<ReturnType<RustyHistoryBackupStorage[K]>>> {
    return callHistoryWorkerHost(port, { kind, args })
  }
  return {
    prepare: () => call("prepare"),
    guard: () => call("guard"),
    download: (...args) => call("download", ...args),
    upload: (...args) => call("upload", ...args),
    coverage: (...args) => call("coverage", ...args),
    aggregate: (...args) => call("aggregate", ...args),
  }
}
