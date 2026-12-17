import { workspace_recovery_evidence_digest } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { LiveWorkspaceSync } from "./peer/workspaceSetLive"
import { fromBase64Url } from "../domain/identity"
import type { HistoryEntry } from "../domain/history"
import type { useTincanban } from "../state"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import { openBrowserWorkspaceEngine } from "../runtime/browserWorkspaceEngine"
import { readPeerHistoryRecoveryObject } from "../recovery/workspacePeerHistoryRecoveryObjects"

/** Read verified checkpoint lineage and retained archive objects under the current identity. */
export async function openWorkspaceArchiveSource(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  readPeer?: LiveWorkspaceSync["readArchiveObject"]) {
  const profile = tincanban.getCurrentProfile(), doc = tincanban.getActiveDoc()
  if (!profile || !doc || doc.id !== workspaceId) throw new Error("Workspace history is unavailable")
  const guard = () => {
    const current = tincanban.getCurrentProfile()
    if (!current || current.identity.personId !== profile.identity.personId || current.device.deviceId !== profile.device.deviceId ||
        current.certificate.signature !== profile.certificate.signature || tincanban.activeWorkspace.id !== workspaceId) {
      throw new Error("Workspace authority changed during history read")
    }
  }
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: doc.ownerPersonId,
    recoveryDigest: workspace_recovery_evidence_digest, assertActive: guard, notify: () => {}, handshake: () => undefined,
    connect: async () => { throw new Error("Archive peer transport is unavailable") } })
  if (!runtime) throw new Error("Workspace checkpoint is unavailable")
  const lineage = await runtime.historyLineage()
  if (lineage.length) await runtime.verifyHistoryLineage(lineage)
  let disposed = false
  const checkpointGuard = await runtime.archiveReadGuard()
  const ensureCurrent = async () => { if (disposed) throw new Error("History read was closed"); guard(); await checkpointGuard(); guard() }
  function identity(baseline: WorkspaceHistoryBaseline) {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(baseline.signed))) as { payload?: { baselineId?: unknown } }
    if (typeof value.payload?.baselineId !== "string") throw new Error("Archive baseline is invalid")
    return value.payload.baselineId
  }
  const remoteReader = async (baselineId: string) => {
    const active = await runtime.activeArchive()
    const { originalArchiveRoute, createLocatedWorkspaceArchiveReader } = await import("@meta-uber/mesh-workspace")
    const baseline = lineage.find(value => identity(value) === baselineId)
    if (!active || !baseline) return
    const route = active.copies?.find(copy => copy.baselineId === baselineId) ?? originalArchiveRoute(baseline)
    if (!route || route.scopeId !== active.route.scopeId) return
    const { getReplicaConfigurations } = await import("./rusty/privateReplicaRepository")
    const configs = (await getReplicaConfigurations(profile.identity.personId)).filter(config =>
      config.workspaceId === workspaceId && config.scopeId === route.scopeId && !config.removalPending)
    if (configs.length !== 1) throw new Error("Archive storage access is unavailable")
    const config = configs[0]!
    const { workspaceSyncAccess } = await import("./rusty/workspaceSyncAccess")
    const access = await workspaceSyncAccess(tincanban, config, guard)
    const { createArchiveRemote } = await import("@meta-uber/mesh-replication/history-archive-remote")
    const { contentKeyForEpoch } = await import("../domain/replicaContentKeys")
    const { decodeBlindBytes } = await import("@meta-uber/mesh-replication/rusty-replica")
    const key = contentKeyForEpoch(config, route.keyEpoch)
    const remote = createArchiveRemote(config, { fetch: access.rusty.fetch, ensureCurrent: access.ensureCurrent })
    const reader = createLocatedWorkspaceArchiveReader({ baseline,
      scope: { scopeId: route.scopeId, keyEpoch: route.keyEpoch, key: decodeBlindBytes(key) },
      locator: route.locator, download: id => remote.download(id), ensureCurrent: access.ensureCurrent })
    return (id: string, binding: ArchiveObjectReadBinding) => access.run(() => reader(id, binding))
  }
  const read = (baselineId: string) => {
    let remote: ReturnType<typeof remoteReader> | undefined
    return async (objectId: string, binding: ArchiveObjectReadBinding) => {
      await ensureCurrent()
      const retained = await readPeerHistoryRecoveryObject(profile.identity.personId, workspaceId, baselineId, objectId, guard)
      if (retained) return retained
      const reader = await (remote ??= remoteReader(baselineId))
      return reader ? reader(objectId, binding) : readPeer?.(workspaceId, baselineId, objectId, ensureCurrent)
    }
  }
  return { runtime, lineage, identity, read, ensureCurrent, dispose() { disposed = true } }
}

export async function createArchivedWorkspaceHistory(tincanban: ReturnType<typeof useTincanban>, workspaceId: string, entityId: string,
  readPeer?: LiveWorkspaceSync["readArchiveObject"]) {
  const source = await openWorkspaceArchiveSource(tincanban, workspaceId, readPeer)
  const { runtime, identity, read, ensureCurrent } = source
  const lineage = source.lineage.slice().reverse(), versions = new Map<string, WorkspaceHistoryBaseline>()
  let position = 0
  return {
    async loadNext() {
      await ensureCurrent()
      const baseline = lineage[position]
      if (!baseline) return { entries: [] as HistoryEntry[], hasMore: false }
      const baselineId = identity(baseline)
      const changes = await runtime.archivedEntityChanges(baseline, entityId, read(baselineId), ensureCurrent)
      await ensureCurrent()
      const entries: HistoryEntry[] = changes.map(change => {
        const meta = change.metadata
        if (!meta || !meta.entityIds.includes(entityId)) throw new Error("Archive entry has no verified item metadata")
        versions.set(change.hash, baseline)
        return { hash: change.hash, time: meta.time, actor: meta.actor, action: meta.action, entityIds: meta.entityIds,
          personId: meta.personId ?? undefined, deviceId: meta.deviceId ?? undefined, authorLabel: meta.personId ? "Unverified author" : "Imported",
          isLegacy: meta.imported ?? false, message: meta.message,
          archive: { sourceId: baselineId, baselineId, historyEpoch: change.historyEpoch, observation: change.observation.type } }
      })
      position++
      return { entries, hasMore: position < lineage.length }
    },
    async readVersion(hash: string) {
      await ensureCurrent()
      const baseline = versions.get(hash)
      if (!baseline) throw new Error("Archived version is unavailable")
      const result = await runtime.archivedEntityVersion(baseline, entityId, hash, read(identity(baseline)), ensureCurrent)
      const { inspectDocument } = await import("../runtime/workspaceDocumentWorkerClient")
      const item = await inspectDocument({ kind: "archived-item", bytes: Uint8Array.from(result.document), workspaceId, entityId })
      await ensureCurrent()
      return { item, baselineId: result.baselineId,
        historyEpoch: result.historyEpoch, observation: result.observation.type }
    },
    dispose: source.dispose,
  }
}
