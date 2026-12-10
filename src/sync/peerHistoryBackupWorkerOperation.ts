import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { HistoryPreparationRemote } from "@meta-uber/mesh-replication/history-preparation-journal"
import type { BlindReplicaConfig } from "../product-replica/config"
import type { PeerHistoryBackup } from "../product-replica"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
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

export async function prepareRustyHistoryBackup({ personId, config, activeBaselineId }: RustyHistoryBackupSource,
  storage: RustyHistoryBackupStorage): Promise<RustyHistoryBackupResult> {
  await storage.guard()
  // Preparation writes are isolated under the captured scope and baseline. The window guards network access and publication.
  const ensureCurrent = () => {}
  const evidence = await createReceivedHistoryBaselineRepository(config.workspaceId, ensureCurrent).readActive()
  if (!evidence?.peerProofs || evidence.baselineId !== activeBaselineId) {
    return { rustyHistoryBackup: undefined }
  }
  const trustedScopeAuthority = await storage.prepare()
  const archive = await storeWorkspaceHistoryLineage({ personId, config, activeBaselineId, trustedScopeAuthority,
    ensureCurrent, guard: storage.guard, remote: storage, download: storage.download })
  return { rustyHistoryBackup: archive }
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
