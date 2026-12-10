import { decodeBlindBytes, downloadRustyObject, inventoryRustyObjects, uploadRustyObject } from "@meta-uber/mesh-replication"
import { createBlobStreamVerifier } from "@meta-uber/mesh-blob/stream"
import { readStoredAttachmentRange } from "../attachments"
import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import type { BlindReplicaConfig } from "../product-replica"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import { createPeerHistoryBackupPublisher } from "./peerHistoryBackupPublisher"
import { peerStore } from "./peerStore"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { privateReplicaConfigurationKey } from "./privateReplicaBinding"
import { withPrivateReplicaOperation } from "./privateReplicaOperation"
import type { BoardReplicaRead } from "./replicationHealth"
import { readStoredWorkspaceAttachments } from "./workspaceDocumentWorkerClient"
import { workspaceRustyFetcher } from "./workspaceRustyFetcher"
import { assertParticipantStorageAccess } from "./workspaceRustyGuard"
import { ensureOwnedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import { createAttachmentAccessGuard } from "./attachmentAccess"
import { readRustyWorkspaceBlob } from "./rustyWorkspaceBlob"
import { assertWorkspaceReplicaPurpose } from "./replicaPurpose"
import { listWorkspaceAttachments } from "./workspaceAttachments"

function observeMirrorDownload(onDownload: () => void) {
  const download: typeof downloadRustyObject = (access, id, fetcher) => {
    onDownload()
    return downloadRustyObject(access, id, fetcher)
  }
  return { inventory: inventoryRustyObjects, download, upload: uploadRustyObject }
}

function mirrorKeyHistory(config: BlindReplicaConfig) {
  return {
    ...Object.fromEntries(Object.entries(config.historicalContentKeys ?? {}).map(([epoch, key]) => [epoch, [Array.from(decodeBlindBytes(key))]])),
    ...Object.fromEntries(Object.entries(config.historicalContentKeyVariants ?? {})
      .map(([epoch, keys]) => [epoch, keys.map(key => Array.from(decodeBlindBytes(key)))])),
  }
}

export async function createWorkspaceMirrorReplica(app: ReturnType<typeof useTincanban>,
  config: BlindReplicaConfig, guard: () => void, reportCoverage?: (status: AttachmentCoverageStatus[]) => void) {
  assertWorkspaceReplicaPurpose(config)
  guard()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during Rusty replication")
  const owner = profile.identity.personId
  const workspace = config.workspaceId
  const binding = privateReplicaConfigurationKey(config)
  const ensureCurrent = async () => {
    guard()
    const configured = (await getReplicaConfigurations(owner)).filter(candidate =>
      candidate.workspaceId === workspace && !candidate.removalPending)
    if (configured.length !== 1 || privateReplicaConfigurationKey(configured[0]!) !== binding) {
      throw new Error("Workspace requires one current Rusty mirror")
    }
    await assertParticipantStorageAccess(app, config)
    guard()
  }
  await ensureCurrent()
  let ownerAuthority = await peerStore.getWorkspaceAuthority(workspace) ?? await peerStore.getWorkspaceCredential(workspace)
  if (!ownerAuthority) ownerAuthority = await ensureOwnedRustyWorkspaceAuthority(config, profile, guard) ?? null
  guard()
  if (!ownerAuthority) throw new Error("Workspace authority is unavailable")
  const fetcher = workspaceRustyFetcher(config, profile, ensureCurrent)
  let observeRead: ((observation: BoardReplicaRead) => void) | undefined
  const opened = await openBrowserWorkspaceEngine({
    workspace, profile,
    genesisOwner: ownerAuthority.genesisOwnerPersonId ?? ownerAuthority.ownerPersonId,
    restore: true,
    archiveAuthority: ownerAuthority.scopeAuthoritySnapshot,
    mirror: { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key: Array.from(decodeBlindBytes(config.contentKey)), history: mirrorKeyHistory(config) },
    rusty: { access: config, fetch: fetcher, objects: observeMirrorDownload(() => observeRead?.({ phase: "catching-up" })) },
    assertActive: guard,
    connect: async () => { throw new Error("Peer routes are managed by the Iroh host") },
    handshake: () => undefined,
    notify: () => { void import("../statePersistence").then(({ reconcile }) => reconcile(defaultStorage, true, workspace)).catch(() => undefined) },
  })
  if (!opened) throw new Error("Workspace checkpoint is unavailable for Rusty replication")
  const runtime = opened
  const readAttachments = async () => {
    if (typeof window === "undefined") return await app.withWorkspaceDoc(workspace, listWorkspaceAttachments) ?? []
    return await readStoredWorkspaceAttachments(workspace) ?? []
  }
  const flushCurrentSnapshot = async () => {
    if (!config.writeToken) throw new Error("The Rusty mirror is read-only")
    if (!await run(true, undefined, true)) throw new Error("Rusty has more workspace data to synchronize")
  }
  const archiveBackup = createPeerHistoryBackupPublisher({
    personId: owner, config, app, ensureCurrent: guard, guard: ensureCurrent, publishSnapshot: flushCurrentSnapshot,
  })
  const covered = new Set<string>()
  let unavailableBlobs: ReadonlySet<string> = new Set()
  let checkingCoverage: Promise<void> | undefined
  function refreshCoverage() {
    if (!reportCoverage || checkingCoverage) return
    checkingCoverage = (async () => {
      const descriptors = await readAttachments()
      const uploaded = await runtime.confirmedMirrorBlobs()
      const statuses: AttachmentCoverageStatus[] = []
      for (const descriptor of descriptors) {
        await ensureCurrent()
        let complete = uploaded.has(descriptor.blobId) || covered.has(descriptor.blobId)
        const unavailable = !complete && unavailableBlobs.has(descriptor.blobId)
        if (!complete && !unavailable) {
          try {
            const readGuard = await createAttachmentAccessGuard(app, config, descriptor, "read", guard)
            complete = await readRustyWorkspaceBlob(config, descriptor, fetcher, readGuard, async source => {
              const verify = createBlobStreamVerifier(descriptor)
              for await (const bytes of source) verify.update(bytes)
              verify.finish()
            })
          } catch { await ensureCurrent() }
        }
        if (complete) covered.add(descriptor.blobId)
        statuses.push({ workspaceId: workspace, descriptor, phase: complete ? "complete" : unavailable ? "unavailable" : "incomplete",
          label: complete ? "Complete on Rusty" : unavailable ? "Rusty unavailable" : "Incomplete on Rusty" })
      }
      await ensureCurrent()
      reportCoverage(statuses)
    })().catch(() => undefined).finally(() => { checkingCoverage = undefined })
  }
  async function queueAttachments() {
    const descriptors = await readAttachments()
    for (const descriptor of descriptors) {
      guard()
      if (await readStoredAttachmentRange(descriptor, 0, 0)) {
        await runtime.dispatch({ type: "queueBlob", descriptor })
      }
    }
  }
  function run(send: boolean, reportRead?: (observation: BoardReplicaRead) => void, publishSnapshot = false) {
    return withPrivateReplicaOperation(owner, config, async () => {
      await ensureCurrent()
      if (publishSnapshot) await runtime.dispatch({ type: "mirrorSnapshot" })
      if (send) {
        await queueAttachments()
        archiveBackup.start()
      }
      try {
        observeRead = reportRead
        const result = await runtime.syncMirror(send)
        await ensureCurrent()
        if (send) unavailableBlobs = result.unavailableBlobs
        observeRead?.(result.checked ? { phase: "checked", checkedAt: Date.now() } : { phase: "catching-up" })
        return result.complete
      } finally {
        observeRead = undefined
        refreshCoverage()
      }
    })
  }
  return {
    sync: (observeRead?: (observation: BoardReplicaRead) => void) => run(!!config.writeToken, observeRead),
    pull: () => run(false),
    flushCurrentSnapshot,
  }
}
