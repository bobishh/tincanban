import { defaultStorage } from "../storage"
import type { WorkspaceHistorySnapshot } from "../product-replica"
import { receiveBlindReplicaHistory, type ReceiveContext } from "./blindReplicaHistoryReceive"
import { rememberAdmittedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import { isArchivedStorageDelta, isArchivedStorageSnapshot, type OpenLegacyArchiveReader } from "./archivedSnapshotCoverage"
import type { BlindReplicaConfig, BlindReplicaStore } from "./blindReplication"
import type { createPeerHistoryBackupPublisher } from "./peerHistoryBackupPublisher"
import { meshTrace } from "./meshTrace"

type HistoryHooks = Pick<BlindReplicaStore, "merge" | "receiveHistoryBaseline" | "coversArchivedDelta" |
  "readHistoryBaseline" | "readHistoryArchive" | "readHistoryRevision" | "prepareHistoryArchive">

export function createBlindHistoryStoreHooks(context: ReceiveContext, publishSnapshot: () => Promise<void>): HistoryHooks {
  const { config, owner, tincanban, guardIdentity, readReplicaProgress } = context
  let historyBackup: Promise<ReturnType<typeof createPeerHistoryBackupPublisher>> | undefined
  const loadHistoryBackup = () => historyBackup ??= import("./peerHistoryBackupPublisher").then(module => module.createPeerHistoryBackupPublisher({
    personId: owner, config, app: tincanban, ensureCurrent: guardIdentity,
    guard: async () => { await readReplicaProgress() }, publishSnapshot, scopeFetch: context.scopeFetch,
  }))
  const openLegacyArchiveReader: OpenLegacyArchiveReader = async () => {
    const { createLegacyArchiveSourceReader } = await import("./peerHistoryStorage")
    const { archiveScopeFetch } = await import("./workspaceHistoryReadAccess")
    guardIdentity()
    const profile = tincanban.getCurrentProfile()
    if (profile?.identity.personId !== owner) throw new Error("Identity is unavailable for archived storage admission")
    return createLegacyArchiveSourceReader(owner, config.workspaceId, guardIdentity, async () => { await readReplicaProgress() }, source =>
      source.origin === config.origin && source.scopeId === config.scopeId && source.servicePublicKey === config.servicePublicKey
        ? context.scopeFetch : archiveScopeFetch(tincanban, profile, source, guardIdentity))
  }
  const receiverContext = { ...context, openLegacyArchiveReader }
  return {
    readHistoryBaseline: createHistorySnapshotReader(config, guardIdentity, loadHistoryBackup),
    readHistoryArchive: async (_id, history) => (await loadHistoryBackup()).read(history),
    readHistoryRevision: async id => {
      const baselineId = await defaultStorage.readWorkspaceBaselineId(id)
      return baselineId ? (await loadHistoryBackup()).revision(baselineId) : undefined
    },
    prepareHistoryArchive: () => {
      void defaultStorage.readWorkspaceBaselineId(config.workspaceId).then(async id => {
        if (id) (await loadHistoryBackup()).start()
      }).catch(error => meshTrace("mesh.rusty.history.backup.failed", { workspaceId: config.workspaceId, error }, "warn"))
    },
    coversArchivedDelta: (id, hashes) => isArchivedStorageDelta(id, owner, hashes, guardIdentity, openLegacyArchiveReader),
    merge: async (id, bytes, authorization) => {
      guardIdentity()
      if (await isArchivedStorageSnapshot(id, owner, bytes, guardIdentity, openLegacyArchiveReader)) return
      await tincanban.mergeAuthorizedWorkspace(id, bytes, authorization)
      await rememberAdmittedRustyWorkspaceAuthority(config, bytes, authorization, guardIdentity)
    },
    receiveHistoryBaseline: async (id, bytes, authorization, history, archive, rejectedRequestId) => {
      const result = await receiveBlindReplicaHistory(receiverContext, id, bytes, authorization, history, archive, rejectedRequestId)
      if (result === "archived") return result
      await rememberAdmittedRustyWorkspaceAuthority(config, bytes, authorization, guardIdentity)
    },
  }
}

function createHistorySnapshotReader(config: BlindReplicaConfig, guardIdentity: () => void,
  loadHistoryBackup: () => Promise<ReturnType<typeof createPeerHistoryBackupPublisher>>) {
  let historySnapshot: { id: string; wire: WorkspaceHistorySnapshot } | undefined
  return async (id: string) => {
    guardIdentity()
    if (id !== config.workspaceId) throw new Error("History baseline belongs to another workspace")
    const baselineId = await defaultStorage.readWorkspaceBaselineId(id)
    guardIdentity()
    if (!baselineId) { historySnapshot = undefined; return undefined }
    if (historySnapshot?.id === baselineId) return historySnapshot.wire
    const { readOwnerHistorySnapshot } = await import("./receivedHistoryBaselineRepository")
    guardIdentity()
    let wire = await readOwnerHistorySnapshot(id, guardIdentity, baselineId)
    if (!wire) throw new Error("Local history proof is unavailable for storage backup")
    if ("basis" in wire) {
      const { legacyHistoryReader, legacyHistoryUsesReplica } = await import("../product-replica")
      if (legacyHistoryUsesReplica(wire, config)) legacyHistoryReader(wire, config)
      else wire = await (await loadHistoryBackup()).readPortableLegacySnapshot(wire)
    }
    guardIdentity()
    historySnapshot = { id: baselineId, wire }
    return wire
  }
}
