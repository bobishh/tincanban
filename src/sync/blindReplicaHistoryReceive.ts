import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { legacyHistoryReader, ownerHistorySnapshotRouting, parseStorageHistorySnapshot, resolveOwnerHistorySnapshot,
  verifyOwnerHistorySnapshot, type HistoryBaselineFetchPort, type StorageHistorySnapshot, type WireHistoryBaseline } from "../product-replica"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import type { RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { peerStore } from "./peerStore"
import { mergeCurrentBlindHistory } from "./blindCurrentHistory"
import { isArchivedOlderStorageSnapshot, isArchivedStorageSnapshot, type DownloadLegacyArchiveObject } from "./archivedSnapshotCoverage"
import type { BlindReplicaConfig } from "./blindReplication"
import type { getPrivateReplicaProgress } from "./privateReplicaRepository"
import { PendingHistoryUpload } from "./rustyCheckpointRecovery"

export type ReceiveContext = { config: BlindReplicaConfig; tincanban: ReturnType<typeof useTincanban>; owner: string
  guardIdentity: () => void; readReplicaProgress: () => ReturnType<typeof getPrivateReplicaProgress>; scopeFetch: RustyFetch;
  downloadLegacyArchiveObject?: DownloadLegacyArchiveObject }

/** A storage snapshot carries the same signed baseline a connected device would send. */
export async function receiveBlindReplicaHistory(context: ReceiveContext, id: string, document: Uint8Array, authorization: unknown,
  history: unknown, historyArchive?: unknown, rejectedRequestId?: string) {
  context.guardIdentity()
  if (id !== context.config.workspaceId) throw new Error("History baseline belongs to another workspace")
  const wire = parseStorageHistorySnapshot(history)
  if (typeof window === "undefined") return receiveHeadlessRustyHistory(context, id, document, authorization, wire, historyArchive, rejectedRequestId)
  return receiveBrowserRustyHistory(context, document, authorization, wire, historyArchive, rejectedRequestId)
}

async function receiveHeadlessRustyHistory(context: ReceiveContext, id: string, document: Uint8Array, authorization: unknown,
  wire: StorageHistorySnapshot, historyArchive: unknown, rejectedRequestId?: string) {
  const { tincanban, owner, guardIdentity, readReplicaProgress } = context
  const ensureCurrent = async () => { guardIdentity(); await readReplicaProgress(); guardIdentity() }
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(id, guardIdentity)
  if (!cached && await coversColdArchive(context, wire, document)) {
    await ensureCurrent()
    return "archived"
  }
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const previous = cached ?? await reverifyActiveHistoryForWorkspace(id, owner, guardIdentity) ?? undefined
  try {
    const merge = (bytes: Uint8Array, evidence: unknown, basis: WasmVerifiedReceivedHistoryBaseline) =>
      tincanban.mergeAuthorizedWorkspace(id, bytes, evidence, undefined, basis)
    const coversArchived = () => isArchivedStorageSnapshot(id, owner, document, guardIdentity, context.downloadLegacyArchiveObject)
    let saveHistoryArchive: Awaited<ReturnType<typeof prepareHistoryArchiveReceipt>>
    let archived = false
    const reused = await mergeCurrentBlindHistory({ previous, signedJson: wire.signedJson, document, authorization, ensureCurrent,
      onSameBaseline: async () => { saveHistoryArchive = await prepareHistoryArchiveReceipt(context, wire, historyArchive) },
      merge: async (...args) => {
        try { await merge(...args) }
        catch (error) {
          if (!await coversArchived()) throw error
          archived = true
        }
      },
    })
    if (archived) return "archived"
    if (!reused && previous && isOlderHistory(wire, previous, id)) {
      // The claimed epoch only selects the check. The verified local archive must cover the document.
      if (!await coversArchived()) throw new Error("Older storage snapshot does not match the archived history")
      await ensureCurrent()
      return "archived"
    }
    if (!reused) {
      saveHistoryArchive = await prepareHistoryArchiveReceipt(context, wire, historyArchive)
      await adoptBlindHistory(context, wire, historyArchive, previous, ensureCurrent, basis => merge(document, authorization, basis), rejectedRequestId)
    }
    await saveHistoryArchive?.()
    return "admitted"
  } finally { if (!cached) previous?.free() }
}

async function receiveBrowserRustyHistory(context: ReceiveContext, document: Uint8Array, authorization: unknown,
  wire: StorageHistorySnapshot, historyArchive: unknown, rejectedRequestId?: string) {
  const { config, owner, guardIdentity, readReplicaProgress, tincanban } = context
  const { workspaceId } = config
  const guard = async () => { guardIdentity(); await readReplicaProgress(); guardIdentity() }
  if (await coversColdArchive(context, wire, document)) {
    await guard()
    return "archived"
  }
  let receipt: ReturnType<typeof prepareHistoryArchiveReceipt> | undefined
  let remote: ReturnType<typeof createArchiveRemote> | undefined
  const { receiveRustyHistoryInWorker } = await import("./peerHistoryArchiveClient")
  const result = await receiveRustyHistoryInWorker({ config, personId: owner, wire, historyArchive }, {
    guard,
    async prepare() {
      await assertNoPendingHistoryUpload(context, rejectedRequestId)
      await (receipt ??= prepareHistoryArchiveReceipt(context, wire, historyArchive))
    },
    async download(_source, objectId) {
      remote ??= createArchiveRemote(config, { fetch: context.scopeFetch, ensureCurrent: guard })
      return remote.download(objectId)
    },
  })
  const covered = () => isArchivedStorageSnapshot(workspaceId, owner, document, guardIdentity, context.downloadLegacyArchiveObject)
  if (result.state === "older") {
    if (!await covered()) throw new Error("Older storage snapshot does not match the archived history")
    await guard()
    return "archived"
  }
  receipt ??= prepareHistoryArchiveReceipt(context, wire, historyArchive)
  const save = await receipt
  const checkActive = async () => {
    await guard()
    if (await defaultStorage.readWorkspaceBaselineId(workspaceId) !== result.baselineId) {
      throw new Error("History basis changed during storage admission")
    }
    guardIdentity()
  }
  await checkActive()
  try { await tincanban.mergeAuthorizedWorkspace(workspaceId, document, authorization, undefined, undefined, checkActive) }
  catch (error) {
    if (result.state !== "reused" || !await covered()) throw error
    await guard()
    return "archived"
  }
  await checkActive()
  await save?.()
  return "admitted"
}

async function coversColdArchive({ config, owner, guardIdentity, downloadLegacyArchiveObject }: ReceiveContext,
  wire: StorageHistorySnapshot, document: Uint8Array) {
  const { workspaceId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  return workspaceId === config.workspaceId && historyEpoch !== undefined &&
    isArchivedOlderStorageSnapshot(workspaceId, owner, document, historyEpoch, guardIdentity, downloadLegacyArchiveObject)
}

function isOlderHistory(wire: StorageHistorySnapshot, previous: WasmVerifiedReceivedHistoryBaseline, id: string) {
  const { workspaceId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  const active = previous.envelope() as { payload: { historyEpoch: number } }
  return workspaceId === id && historyEpoch !== undefined && historyEpoch < active.payload.historyEpoch
}

async function adoptBlindHistory(context: ReceiveContext, wire: StorageHistorySnapshot, historyArchive: unknown,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined, ensureCurrent: () => Promise<void>,
  merge: (basis: WasmVerifiedReceivedHistoryBaseline) => Promise<void>, rejectedRequestId?: string) {
  const { config, tincanban, guardIdentity } = context
  if (typeof window !== "undefined") throw new Error("Native Rusty activation requires a worker")
  const id = config.workspaceId
  await assertNoPendingHistoryUpload(context, rejectedRequestId)
  const record = await peerStore.getWorkspaceAuthority(id) ?? await peerStore.getWorkspaceCredential(id)
  guardIdentity()
  const trustedScopeAuthority = record?.scopeAuthoritySnapshot
  const archiveFetch = (): HistoryBaselineFetchPort =>
    ({ download: createArchiveRemote(config, { fetch: context.scopeFetch, ensureCurrent }).download, ensureCurrent })
  let archive: { wire: WireHistoryBaseline; coversHeads: (heads: readonly string[]) => Promise<boolean> } | undefined
  let candidate: WasmVerifiedReceivedHistoryBaseline
  if ("basis" in wire) {
    const fetch = archiveFetch()
    const reader = legacyHistoryReader(wire, config)
    candidate = await reader.receive({ trustedScopeAuthority, previous, fetch, ensureCurrent: guardIdentity })
    archive = { wire, coversHeads: heads => reader.coversHeads(candidate, heads, fetch) }
  } else {
    const resolved = await resolveOwnerHistorySnapshot(wire, historyArchive, config, "kind" in wire ? archiveFetch() : undefined, guardIdentity)
    candidate = verifyOwnerHistorySnapshot(resolved, id, trustedScopeAuthority, previous, guardIdentity)
  }
  let adopted = false
  try {
    if (typeof window === "undefined") {
      const { activatePeerBrowserHistoryBaseline } = await import("./browserPeerHistoryBaselineReceive")
      await activatePeerBrowserHistoryBaseline({ workspaceId: id, candidate, tincanban, ensureCurrent: guardIdentity,
        ...(archive ? { archive } : {}) })
    }
    adopted = true
    await ensureCurrent()
    await merge(candidate)
  } finally { if (!adopted) candidate.free() }
}

async function assertNoPendingHistoryUpload(context: ReceiveContext, rejectedRequestId?: string) {
  const progress = await context.readReplicaProgress()
  context.guardIdentity()
  if (progress.pending && progress.pending.requestId !== rejectedRequestId) {
    throw new PendingHistoryUpload("Confirm the saved storage upload before switching history")
  }
}

async function prepareHistoryArchiveReceipt(context: ReceiveContext, wire: StorageHistorySnapshot, value: unknown) {
  if (value === undefined && !("kind" in wire)) return
  const { config, owner, guardIdentity, readReplicaProgress } = context
  const { capturePeerHistoryBackup } = await import("../product-replica")
  const { createPeerHistoryBackupRepository } = await import("./peerHistoryBackupRepository")
  const { workspaceId, baselineId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  if (workspaceId !== config.workspaceId || "basis" in wire) throw new Error("Portable archive requires an owner-attested history baseline")
  const route = capturePeerHistoryBackup(value, workspaceId, baselineId, historyEpoch)
  return async () => {
    await readReplicaProgress()
    guardIdentity()
    await createPeerHistoryBackupRepository(owner, config, guardIdentity).write(baselineId, route)
  }
}
