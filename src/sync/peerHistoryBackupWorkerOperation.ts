import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { HistoryPreparationRemote } from "@meta-uber/mesh-replication/history-preparation-journal"
import type { BlindReplicaConfig } from "../product-replica/config"
import type { PeerHistoryBackup } from "../product-replica"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { readWorkspaceHistoryLineage, storeWorkspaceHistoryLineage } from "./peerHistoryStorage"
import { copyPeerHistoryObjects } from "./peerHistoryRecovery"
import { retainLocalPeerHistoryArchive } from "./workspacePeerHistoryRecoveryObjects"
import { callHistoryWorkerHost } from "./peerHistoryArchiveWorkerContract"

export type RustyHistoryBackupSource = { personId: string; config: BlindReplicaConfig; activeBaselineId: string }
export type RustyHistoryBackupStorage = HistoryPreparationRemote & {
  prepare(): Promise<unknown>
  guard(): Promise<void>
  download(source: BlindReplicaConfig, id: string): Promise<EncryptedArchiveObject>
}
type Operation = keyof RustyHistoryBackupStorage
export type RustyHistoryBackupCall = { [K in Operation]: { kind: K; args: Parameters<RustyHistoryBackupStorage[K]> } }[Operation]
export type RustyHistoryBackupRequest = RustyHistoryBackupSource & { storage: MessagePort } &
  ({ kind: "rusty-history-backup" } | { kind: "rusty-history-retain" })
export type RustyHistoryBackupResult = { rustyHistoryBackup: PeerHistoryBackup | undefined }

/** Retain authenticated archive bytes before their source connection is revoked. */
export async function retainRustyHistoryBackup(input: RustyHistoryBackupSource, storage: Pick<RustyHistoryBackupStorage, "prepare" | "guard" | "download">) {
  const { personId, config } = input
  const { guard, download } = storage
  const ensureCurrent = () => {}
  await guard()
  const chain = await readWorkspaceHistoryLineage({ ...input, trustedScopeAuthority: await storage.prepare(),
    ensureCurrent, guard, download }, config)
  for (const source of chain) {
    const batch = new Map<string, Uint8Array>()
    async function flush() {
      if (!batch.size) return
      await guard()
      await retainLocalPeerHistoryArchive(personId, config.workspaceId, source.baselineId, batch, ensureCurrent)
      batch.clear()
    }
    await copyPeerHistoryObjects(source, guard, async (id, _binding, bytes) => {
      batch.set(id, bytes)
      if (batch.size >= 32) await flush()
    })
    await flush()
  }
  await guard()
}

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
