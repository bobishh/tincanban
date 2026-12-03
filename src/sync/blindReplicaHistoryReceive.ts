import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { legacyHistoryReader, ownerHistorySnapshotRouting, parseStorageHistorySnapshot, resolveOwnerHistorySnapshot,
  verifyOwnerHistorySnapshot, type HistoryBaselineFetchPort, type StorageHistorySnapshot, type WireHistoryBaseline } from "../product-replica"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import type { RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { peerStore } from "./peerStore"
import { mergeCurrentBlindHistory } from "./blindCurrentHistory"
import { isArchivedStorageSnapshot, type OpenLegacyArchiveReader } from "./archivedSnapshotCoverage"
import { activatePeerBrowserHistoryBaseline } from "./browserPeerHistoryBaselineReceive"
import type { BlindReplicaConfig } from "./blindReplication"
import type { getPrivateReplicaProgress } from "./privateReplicaRepository"
import { PendingHistoryUpload } from "./rustyCheckpointRecovery"

export type ReceiveContext = { config: BlindReplicaConfig; tincanban: ReturnType<typeof useTincanban>; owner: string
  guardIdentity: () => void; readReplicaProgress: () => ReturnType<typeof getPrivateReplicaProgress>; scopeFetch: RustyFetch;
  openLegacyArchiveReader?: OpenLegacyArchiveReader }

/** A storage snapshot carries the same signed baseline a connected device would send. */
export async function receiveBlindReplicaHistory(context: ReceiveContext, id: string, document: Uint8Array, authorization: unknown,
  history: unknown, historyArchive?: unknown, rejectedRequestId?: string) {
  const { config, tincanban, owner, guardIdentity, readReplicaProgress } = context
  guardIdentity()
  if (id !== config.workspaceId) throw new Error("History baseline belongs to another workspace")
  const wire = parseStorageHistorySnapshot(history)
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(id, guardIdentity)
  const previous = cached ?? await reverifyActiveHistoryForWorkspace(id, owner, guardIdentity) ?? undefined
  try {
    const ensureCurrent = async () => { guardIdentity(); await readReplicaProgress(); guardIdentity() }
    const merge = (bytes: Uint8Array, evidence: unknown, basis: WasmVerifiedReceivedHistoryBaseline) =>
      tincanban.mergeAuthorizedWorkspace(id, bytes, evidence, undefined, basis)
    const coversArchived = () => isArchivedStorageSnapshot(id, owner, document, guardIdentity, context.openLegacyArchiveReader)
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

function isOlderHistory(wire: StorageHistorySnapshot, previous: WasmVerifiedReceivedHistoryBaseline, id: string) {
  const { workspaceId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  const active = previous.envelope() as { payload: { historyEpoch: number } }
  return workspaceId === id && historyEpoch !== undefined && historyEpoch < active.payload.historyEpoch
}

async function adoptBlindHistory(context: ReceiveContext, wire: StorageHistorySnapshot, historyArchive: unknown,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined, ensureCurrent: () => Promise<void>,
  merge: (basis: WasmVerifiedReceivedHistoryBaseline) => Promise<void>, rejectedRequestId?: string) {
  const { config, tincanban, guardIdentity } = context
  const id = config.workspaceId
  const progress = await context.readReplicaProgress()
  guardIdentity()
  if (progress.pending && progress.pending.requestId !== rejectedRequestId) {
    throw new PendingHistoryUpload("Confirm the saved storage upload before switching history")
  }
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
    await activatePeerBrowserHistoryBaseline({ workspaceId: id, candidate, tincanban, ensureCurrent: guardIdentity,
      ...(archive ? { archive } : {}) })
    adopted = true
    await ensureCurrent()
    await merge(candidate)
  } finally { if (!adopted) candidate.free() }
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
