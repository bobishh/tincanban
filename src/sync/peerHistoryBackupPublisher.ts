import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { captureOwnerHistorySnapshot, legacyHistoryUsesReplica, ownerHistorySnapshotRouting, parseWireHistoryBaseline,
  type WireHistoryBaseline, type WorkspaceHistorySnapshot } from "../product-replica"
import { encodeBlindBytes, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { defaultStorage } from "../storage"
import type { useTincanban } from "../state"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { peerStore } from "./peerStore"
import { storeWorkspaceHistoryLineage } from "./peerHistoryStorage"
import { meshTrace } from "./meshTrace"
import { archiveScopeFetch, prepareArchiveScopeUpload } from "./workspaceHistoryReadAccess"
import { createPeerHistoryBackupReader } from "./peerHistoryBackupReader"
import { verifyPeerReceivedHistoryBaseline } from "./peerHistoryBaselineReceiver"

let backupInProgress = false

function needsArchiveBackup(evidence: { peerProofs?: unknown; wire?: unknown }, config: BlindReplicaConfig) {
  if (evidence.peerProofs) return true
  if (evidence.wire === undefined) return false
  return !legacyHistoryUsesReplica(parseWireHistoryBaseline(evidence.wire), config)
}

/** Slow original-history transfer runs outside the board delivery pass and its outbox lock. */
export function createPeerHistoryBackupPublisher(input: { personId: string; config: BlindReplicaConfig; app: ReturnType<typeof useTincanban>;
  ensureCurrent: () => void; guard: () => Promise<void>; publishSnapshot: () => Promise<void>; scopeFetch: RustyFetch }) {
  const { personId, config, app, ensureCurrent, guard, publishSnapshot, scopeFetch } = input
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
    if (!evidence || evidence.baselineId !== activeBaselineId || !needsArchiveBackup(evidence, config)) return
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
    async readPortableLegacySnapshot(history: WireHistoryBaseline) {
      const { baselineId } = ownerHistorySnapshotRouting(history)
      const reader = createPeerHistoryBackupReader({ workspaceId, personId, activeId: Promise.resolve(baselineId),
        ensureCurrent, guard, fetchFor: () => scopeFetch, destination: config })
      const source = await reader.readBaseline(baselineId)
      if (!source || encodeBlindBytes(source.signedJson) !== history.signedJson) {
        throw new Error("Confirm the archived history on this Rusty before publishing the board")
      }
      const trustedScopeAuthority = (await peerStore.getWorkspaceAuthority(workspaceId))?.scopeAuthoritySnapshot
      const basis = await verifyPeerReceivedHistoryBaseline({ signedJson: source.signedJson, baselineDocument: source.document,
        trustedScopeAuthority, fetch: { ensureCurrent: guard, read: async (id, binding) => binding && source.read(id, binding) }, ensureCurrent })
      try {
        const objects = [...basis.plaintextObjects() as Map<string, Uint8Array>].map(([objectId, bytes]) => ({ objectId, bytes }))
        return captureOwnerHistorySnapshot({ signedJson: source.signedJson, document: source.document, peerProofs: { objects } })
      } finally { basis.free() }
    },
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
