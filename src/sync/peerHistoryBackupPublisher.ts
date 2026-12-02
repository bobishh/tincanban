import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { ownerHistorySnapshotRouting, type WorkspaceHistorySnapshot } from "../product-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { defaultStorage } from "../storage"
import type { useTincanban } from "../state"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { peerStore } from "./peerStore"
import { storeWorkspaceHistoryLineage } from "./peerHistoryStorage"
import { meshTrace } from "./meshTrace"
import { archiveScopeFetch, prepareArchiveScopeUpload } from "./workspaceHistoryReadAccess"

let backupInProgress = false

/** Slow original-history transfer runs outside the board delivery pass and its outbox lock. */
export function createPeerHistoryBackupPublisher(input: { personId: string; config: BlindReplicaConfig; app: ReturnType<typeof useTincanban>;
  ensureCurrent: () => void; guard: () => Promise<void>; publishSnapshot: () => Promise<void> }) {
  const { personId, config, app, ensureCurrent, guard, publishSnapshot } = input
  const workspaceId = config.workspaceId
  const repository = createPeerHistoryBackupRepository(personId, config, ensureCurrent)
  let nextAttempt = 0
  let lastCheck: { baselineId: string | null; until: number } | undefined
  const readId = () => defaultStorage.readWorkspaceBaselineId(workspaceId)

  async function prepare() {
    const activeBaselineId = await readId()
    if (lastCheck?.baselineId === activeBaselineId && lastCheck.until > Date.now()) return
    lastCheck = { baselineId: activeBaselineId, until: Date.now() + 60_000 }
    if (!activeBaselineId || (await repository.read(activeBaselineId))?.keyEpoch === config.keyEpoch) return
    const evidence = await createReceivedHistoryBaselineRepository(workspaceId, ensureCurrent).readActive()
    if (!evidence?.peerProofs || evidence.baselineId !== activeBaselineId) return
    const trustedScopeAuthority = (await peerStore.getWorkspaceAuthority(workspaceId))?.scopeAuthoritySnapshot
    if (!trustedScopeAuthority) throw new Error("History backup requires the current signed workspace authority")
    ensureCurrent()
    const profile = app.getCurrentProfile()
    if (profile?.identity.personId !== personId) throw new Error("Identity is unavailable for archive backup")
    const scopeFetch = await prepareArchiveScopeUpload(app, profile, config, trustedScopeAuthority, ensureCurrent, guard)
    const remote = createArchiveRemote(config, { fetch: scopeFetch, ensureCurrent: guard })
    const archive = await storeWorkspaceHistoryLineage({ personId, config, activeBaselineId, trustedScopeAuthority, ensureCurrent, guard, remote,
      fetchFor: selected => archiveScopeFetch(app, profile, selected, ensureCurrent) })
    await guard()
    if (await readId() !== activeBaselineId) return
    await repository.write(activeBaselineId, archive)
    await publishSnapshot()
  }

  return {
    async read(history: WorkspaceHistorySnapshot) {
      if ("basis" in history) return
      const { baselineId } = ownerHistorySnapshotRouting(history)
      return repository.read(baselineId)
    },
    async revision(baselineId: string) {
      const archive = await repository.read(baselineId)
      return archive ? `${baselineId}:${archive.entries[0]!.root.root.ciphertextId}` : baselineId
    },
    start() {
      if (backupInProgress || nextAttempt > Date.now() || config.boardAccess || config.removalPending) return
      backupInProgress = true
      void prepare().catch(error => {
        nextAttempt = Date.now() + 60_000
        try { ensureCurrent() } catch { return }
        meshTrace("mesh.rusty.history.backup.failed", { workspaceId, error }, "warn")
      }).finally(() => { backupInProgress = false })
    },
  }
}
