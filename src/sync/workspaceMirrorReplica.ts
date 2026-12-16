import { decodeBlindBytes, downloadRustyObject, inventoryRustyObjects, uploadRustyObject } from "@meta-uber/mesh-replication"
import { createBlobStreamVerifier } from "@meta-uber/mesh-blob/stream"
import { readStoredAttachmentRange } from "../attachments"
import type { LocalProfile } from "../domain/identity"
import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { capturePeerHistoryBackup, type BlindReplicaConfig, type PeerHistoryBackup } from "../product-replica"
import { createPeerHistoryBackupRepository } from "./peerHistoryBackupRepository"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import { createPeerHistoryBackupPublisher } from "./peerHistoryBackupPublisher"
import { peerStore } from "./peerStore"
import { getReplicaConfigurations } from "./privateReplicaRepository"
import { privateReplicaConfigurationKey } from "./privateReplicaBinding"
import { withPrivateReplicaOperation } from "./privateReplicaOperation"
import type { BoardReplicaRead } from "./replicationHealth"
import { readStoredWorkspaceMirrorAttachments } from "./workspaceDocumentWorkerClient"
import { createRustyAuthorityPass } from "./rustyIdentityTransport"
import { workspaceRustyFetcher } from "./workspaceRustyFetcher"
import { assertParticipantStorageAccess } from "./workspaceRustyGuard"
import { ensureOwnedRustyWorkspaceAuthority } from "./rustyWorkspaceAuthority"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import { createAttachmentAccessGuard } from "./attachmentAccess"
import { readRustyWorkspaceBlob } from "./rustyWorkspaceBlob"
import { assertWorkspaceReplicaPurpose } from "./replicaPurpose"
import { listWorkspaceMirrorAttachments } from "./workspaceAttachments"
import { createWorkspaceMirrorCompaction } from "./workspaceMirrorCompaction"

function observeMirrorDownload(onDownload: () => void, onInventory: (inventory: Awaited<ReturnType<typeof inventoryRustyObjects>>) => void) {
  const download: typeof downloadRustyObject = (access, id, fetcher) => {
    onDownload()
    return downloadRustyObject(access, id, fetcher)
  }
  const inventory: typeof inventoryRustyObjects = async (...args) => {
    const result = await inventoryRustyObjects(...args)
    onInventory(result)
    return result
  }
  return { inventory, download, upload: uploadRustyObject }
}

function mirrorReadObservations() {
  let inventory: Awaited<ReturnType<typeof inventoryRustyObjects>> | undefined
  let read: ((observation: BoardReplicaRead) => void) | undefined
  let downloaded = false
  return {
    objects: observeMirrorDownload(() => { downloaded = true; read?.({ phase: "catching-up" }) }, result => { inventory = result }),
    report: (observe: typeof read) => { read = observe; if (observe) downloaded = false },
    inventory: () => inventory,
    didDownload: () => downloaded,
  }
}

function mirrorKeyHistory(config: BlindReplicaConfig) {
  return {
    ...Object.fromEntries(Object.entries(config.historicalContentKeys ?? {}).map(([epoch, key]) => [epoch, [Array.from(decodeBlindBytes(key))]])),
    ...Object.fromEntries(Object.entries(config.historicalContentKeyVariants ?? {})
      .map(([epoch, keys]) => [epoch, keys.map(key => Array.from(decodeBlindBytes(key)))])),
  }
}

async function mirrorAuthority(workspace: string, config: BlindReplicaConfig, profile: LocalProfile, guard: () => void) {
  return await peerStore.getWorkspaceAuthority(workspace) ?? await peerStore.getWorkspaceCredential(workspace) ??
    await ensureOwnedRustyWorkspaceAuthority(config, profile, guard)
}

function retainMirrorArchiveRoute(owner: string, config: BlindReplicaConfig, guard: () => void) {
  const backups = createPeerHistoryBackupRepository(owner, config, guard)
  let savedRoute: string | undefined
  return async ({ baselineId, route }: { baselineId: string; route: string }) => {
    if (savedRoute === route) return
    let backup: PeerHistoryBackup
    try { backup = capturePeerHistoryBackup(JSON.parse(route), config.workspaceId, baselineId) }
    catch { return } // A locator is optional and cannot admit board history.
    await backups.write(baselineId, backup)
    savedRoute = route
  }
}

function sameBlobSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const id of left) if (!right.has(id)) return false
  return true
}

function createCachedMirrorAttachmentsReader(app: ReturnType<typeof useTincanban>, workspace: string) {
  let cached: { key: string; files: ReturnType<typeof listWorkspaceMirrorAttachments> } | undefined
  const currentKey = async () => {
    const state = await defaultStorage.readAdmittedEditorState(workspace).catch(() => undefined)
    return state?.current && state.heads?.length ? state.heads.join(",") : undefined
  }
  const read = async () => {
    const key = await currentKey()
    if (key && cached?.key === key) return { files: cached.files, key }
    const loaded = typeof window === "undefined"
      ? await app.withWorkspaceDoc(workspace, listWorkspaceMirrorAttachments)
      : await readStoredWorkspaceMirrorAttachments(workspace)
    const files = loaded ?? { replicable: [], unsupported: [] }
    if (key && loaded) cached = { key, files }
    return { files, key }
  }
  return { read, currentKey }
}

function createMirrorCoverageRefresher(input: {
  app: ReturnType<typeof useTincanban>
  config: BlindReplicaConfig
  workspace: string
  guard: () => void
  ensureCurrent: () => Promise<void>
  fetcher: ReturnType<typeof workspaceRustyFetcher>
  readAttachments: ReturnType<typeof createCachedMirrorAttachmentsReader>
  confirmedMirrorBlobs: () => Promise<ReadonlySet<string>>
  covered: Set<string>
  unavailableBlobs: () => ReadonlySet<string>
  reportCoverage?: (status: AttachmentCoverageStatus[]) => void
}) {
  const { app, config, workspace, guard, ensureCurrent, fetcher, readAttachments, confirmedMirrorBlobs, covered, unavailableBlobs, reportCoverage } = input
  let checkingCoverage: Promise<void> | undefined
  let lastCoverageKey: string | undefined
  let coverageIncomplete = true
  return (docKey: string | undefined, hadActivity: boolean) => {
    if (!reportCoverage || checkingCoverage) return
    if (docKey && lastCoverageKey === docKey && !coverageIncomplete && !hadActivity) return
    checkingCoverage = (async () => {
      const { files: { replicable, unsupported }, key } = await readAttachments.read()
      const uploaded = await confirmedMirrorBlobs()
      for (const blobId of uploaded) covered.add(blobId)
      const statuses: AttachmentCoverageStatus[] = unsupported.map(descriptor => ({
        workspaceId: workspace, descriptor, phase: "unsupported", label: "Rusty backup unavailable",
      }))
      const unavailableSet = unavailableBlobs()
      for (const descriptor of replicable) {
        await ensureCurrent()
        let complete = uploaded.has(descriptor.blobId) || covered.has(descriptor.blobId)
        const unavailable = !complete && unavailableSet.has(descriptor.blobId)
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
      lastCoverageKey = key
      coverageIncomplete = statuses.some(status => status.phase === "incomplete" || status.phase === "unavailable")
      reportCoverage(statuses)
    })().catch(() => undefined).finally(() => { checkingCoverage = undefined })
  }
}

function mirrorConnectionGuard(app: ReturnType<typeof useTincanban>, owner: string, config: BlindReplicaConfig, guard: () => void) {
  const binding = privateReplicaConfigurationKey(config)
  return async () => {
    guard()
    const configured = (await getReplicaConfigurations(owner)).filter(candidate =>
      candidate.workspaceId === config.workspaceId && !candidate.removalPending)
    if (configured.length !== 1 || privateReplicaConfigurationKey(configured[0]!) !== binding) {
      throw new Error("Workspace requires one current Rusty mirror")
    }
    await assertParticipantStorageAccess(app, config)
    guard()
  }
}

export async function createWorkspaceMirrorReplica(app: ReturnType<typeof useTincanban>,
  config: BlindReplicaConfig, guard: () => void, reportCoverage?: (status: AttachmentCoverageStatus[]) => void) {
  assertWorkspaceReplicaPurpose(config)
  guard()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during Rusty replication")
  const { identity: { personId: owner } } = profile
  const { workspaceId: workspace } = config
  const ensureCurrent = mirrorConnectionGuard(app, owner, config, guard)
  await ensureCurrent()
  const ownerAuthority = await mirrorAuthority(workspace, config, profile, guard)
  guard()
  if (!ownerAuthority) throw new Error("Workspace authority is unavailable")
  const authorityPass = createRustyAuthorityPass()
  const fetcher = workspaceRustyFetcher(config, profile, ensureCurrent, authorityPass)
  const reads = mirrorReadObservations()
  const opened = await openBrowserWorkspaceEngine({
    workspace, profile,
    genesisOwner: ownerAuthority.genesisOwnerPersonId ?? ownerAuthority.ownerPersonId,
    restore: true,
    archiveAuthority: ownerAuthority.scopeAuthoritySnapshot,
    mirror: { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key: Array.from(decodeBlindBytes(config.contentKey)), history: mirrorKeyHistory(config) },
    rusty: { access: config, fetch: fetcher, objects: reads.objects },
    assertActive: guard,
    connect: async () => { throw new Error("Peer routes are managed by the Iroh host") },
    handshake: () => undefined,
    notify: () => { void import("../statePersistence").then(({ reconcile }) => reconcile(defaultStorage, true, workspace)).catch(() => undefined) },
  })
  if (!opened) throw new Error("Workspace checkpoint is unavailable for Rusty replication")
  const runtime = opened
  const compactMirror = createWorkspaceMirrorCompaction(app, config, profile, fetcher, ensureCurrent)
  const saveArchiveRoute = retainMirrorArchiveRoute(owner, config, guard)
  const readAttachments = createCachedMirrorAttachmentsReader(app, workspace)
  const flushCurrentSnapshot = async (archive?: { baselineId: string; backup: PeerHistoryBackup }) => {
    if (!config.writeToken) throw new Error("The Rusty mirror is read-only")
    const event = archive ? { type: "mirrorSnapshot", baseline: archive.baselineId, route: JSON.stringify(archive.backup) }
      : { type: "mirrorSnapshot" }
    if (!await run(true, undefined, event)) throw new Error("Rusty has more workspace data to synchronize")
  }
  const archiveBackup = createPeerHistoryBackupPublisher({
    personId: owner, config, app, ensureCurrent: guard, guard: ensureCurrent,
    publishSnapshot: (baselineId, backup) => flushCurrentSnapshot({ baselineId, backup }),
  })
  const covered = new Set<string>()
  const queuedBlobs = new Set<string>()
  let unavailableBlobs: ReadonlySet<string> = new Set()
  const refreshCoverage = createMirrorCoverageRefresher({
    app, config, workspace, guard, ensureCurrent, fetcher, readAttachments,
    confirmedMirrorBlobs: () => runtime.confirmedMirrorBlobs(),
    covered, unavailableBlobs: () => unavailableBlobs, reportCoverage,
  })
  async function queueAttachments() {
    const { files: { replicable }, key } = await readAttachments.read()
    let queuedAny = false
    for (const descriptor of replicable) {
      guard()
      if (covered.has(descriptor.blobId) || queuedBlobs.has(descriptor.blobId)) continue
      if (await readStoredAttachmentRange(descriptor, 0, 0)) {
        await runtime.dispatch({ type: "queueBlob", descriptor })
        queuedBlobs.add(descriptor.blobId)
        queuedAny = true
      }
    }
    return { key, queuedAny }
  }
  function run(send: boolean, reportRead?: (observation: BoardReplicaRead) => void, snapshot?: { type: string }) {
    return withPrivateReplicaOperation(owner, config, () => authorityPass.run(async () => {
      await ensureCurrent()
      if (snapshot) await runtime.dispatch(snapshot)
      const queued = send ? await queueAttachments() : { key: await readAttachments.currentKey(), queuedAny: false }
      let hadActivity = queued.queuedAny
      try {
        reads.report(reportRead)
        const result = await runtime.syncMirror(send)
        await ensureCurrent()
        if (result.archive) await saveArchiveRoute(result.archive)
        if (send) archiveBackup.start(result.archive)
        if (result.complete && send) await compactMirror(reads.inventory())
        if (send) {
          if (!sameBlobSet(unavailableBlobs, result.unavailableBlobs)) hadActivity = true
          unavailableBlobs = result.unavailableBlobs
        }
        if (reads.didDownload() || !result.complete) hadActivity = true
        reportRead?.(result.checked ? { phase: "checked", checkedAt: Date.now() } : { phase: "catching-up" })
        return result.complete
      } finally {
        reads.report(undefined)
        refreshCoverage(queued.key, hadActivity)
      }
    }))
  }
  return {
    sync: (observeRead?: (observation: BoardReplicaRead) => void) => run(!!config.writeToken, observeRead),
    pull: () => run(false),
    flushCurrentSnapshot,
  }
}
