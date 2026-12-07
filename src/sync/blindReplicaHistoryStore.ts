import { defaultStorage } from "../storage"
import type { WorkspaceHistorySnapshot } from "../product-replica"
import { receiveBlindReplicaHistory, type ReceiveContext } from "./blindReplicaHistoryReceive"
import { rememberAdmittedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import { isArchivedStorageDelta, isArchivedStorageSnapshot, type DownloadLegacyArchiveObject } from "./archivedSnapshotCoverage"
import type { BlindReplicaConfig, BlindReplicaStore } from "./blindReplication"
import type { createPeerHistoryBackupPublisher } from "./peerHistoryBackupPublisher"
import { meshTrace } from "./meshTrace"
import type { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"

type HistoryHooks = Pick<BlindReplicaStore, "merge" | "receiveHistoryBaseline" | "coversArchivedDelta" |
  "readHistoryBaseline" | "readHistoryArchive" | "readHistoryRevision" | "prepareHistoryArchive">

export function createBlindHistoryStoreHooks(context: ReceiveContext, publishSnapshot: () => Promise<void>): HistoryHooks {
  const { config, owner, tincanban, guardIdentity, readReplicaProgress } = context
  let historyBackup: Promise<ReturnType<typeof createPeerHistoryBackupPublisher>> | undefined
  const loadHistoryBackup = () => historyBackup ??= import("./peerHistoryBackupPublisher").then(module => module.createPeerHistoryBackupPublisher({
    personId: owner, config, app: tincanban, ensureCurrent: guardIdentity,
    guard: async () => { await readReplicaProgress() }, publishSnapshot,
  }))
  const downloadLegacyArchiveObject: DownloadLegacyArchiveObject = async (coordinates, objectId) => {
    const [{ archiveScopeFetch }, { createArchiveRemote }, repository] = await Promise.all([
      import("./workspaceHistoryReadAccess"), import("@meta-uber/mesh-replication/history-archive-remote"), import("./privateReplicaRepository"),
    ])
    const source = (await repository.getReplicaConfigurations(owner)).find(candidate => candidate.workspaceId === config.workspaceId &&
      !candidate.removalPending && candidate.origin === coordinates.origin && candidate.scopeId === coordinates.scopeId &&
      candidate.servicePublicKey === coordinates.servicePublicKey && candidate.policyRevision === coordinates.policyRevision &&
      candidate.keyEpoch === coordinates.keyEpoch)
    const profile = tincanban.getCurrentProfile()
    if (!source || profile?.identity.personId !== owner) throw new Error("Identity or storage access changed during archived storage admission")
    const fetch = source.origin === config.origin && source.scopeId === config.scopeId && source.servicePublicKey === config.servicePublicKey
      ? context.scopeFetch : archiveScopeFetch(tincanban, profile, source, guardIdentity)
    return createArchiveRemote(source, { fetch, ensureCurrent: async () => {
      guardIdentity()
      await readReplicaProgress()
      await repository.getPrivateReplicaProgress(owner, source)
      guardIdentity()
    } }).download(objectId)
  }
  const receiverContext = { ...context, downloadLegacyArchiveObject }
  return {
    readHistoryBaseline: createHistorySnapshotReader(context),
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
    coversArchivedDelta: (id, hashes) => isArchivedStorageDelta(id, owner, hashes, guardIdentity, downloadLegacyArchiveObject),
    merge: async (id, bytes, authorization) => {
      guardIdentity()
      if (await isArchivedStorageSnapshot(id, owner, bytes, guardIdentity, downloadLegacyArchiveObject)) return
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

function createHistorySnapshotReader({ config, owner, guardIdentity, readReplicaProgress, scopeFetch }: ReceiveContext) {
  let historySnapshot: { id: string; wire: WorkspaceHistorySnapshot } | undefined
  let remote: Promise<ReturnType<typeof createArchiveRemote>> | undefined
  const guard = async () => {
    guardIdentity()
    await readReplicaProgress()
    guardIdentity()
  }
  const storage = {
    guard,
    async download(_source: BlindReplicaConfig, objectId: string) {
      remote ??= import("@meta-uber/mesh-replication/history-archive-remote")
        .then(module => module.createArchiveRemote(config, { fetch: scopeFetch, ensureCurrent: guard }))
      return (await remote).download(objectId)
    },
  }
  return async (id: string) => {
    guardIdentity()
    if (id !== config.workspaceId) throw new Error("History baseline belongs to another workspace")
    const baselineId = await defaultStorage.readWorkspaceBaselineId(id)
    guardIdentity()
    if (!baselineId) { historySnapshot = undefined; return undefined }
    if (historySnapshot?.id === baselineId) return historySnapshot.wire
    const { readRustyHistorySnapshotInWorker } = await import("./peerHistoryArchiveClient")
    guardIdentity()
    const wire = await readRustyHistorySnapshotInWorker({ config, personId: owner, activeBaselineId: baselineId }, storage)
    if (await defaultStorage.readWorkspaceBaselineId(id) !== baselineId) {
      throw new Error("Local board history changed before snapshot export")
    }
    guardIdentity()
    historySnapshot = { id: baselineId, wire }
    return wire
  }
}
