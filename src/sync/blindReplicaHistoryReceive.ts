import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { legacyHistoryReader, ownerHistorySnapshotRouting, parseWorkspaceHistorySnapshot, verifyOwnerHistorySnapshot, type HistoryBaselineFetchPort } from "../product-replica"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import type { RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { peerStore } from "./peerStore"
import { mergeCurrentBlindHistory } from "./blindCurrentHistory"
import { isArchivedStorageSnapshot, type OpenLegacyArchiveReader } from "./archivedSnapshotCoverage"
import { activatePeerBrowserHistoryBaseline } from "./browserPeerHistoryBaselineReceive"
import type { BlindReplicaConfig } from "./blindReplication"
import type { getPrivateReplicaProgress } from "./privateReplicaRepository"

export type ReceiveContext = { config: BlindReplicaConfig; tincanban: ReturnType<typeof useTincanban>; owner: string
  guardIdentity: () => void; readReplicaProgress: () => ReturnType<typeof getPrivateReplicaProgress>; scopeFetch: RustyFetch;
  openLegacyArchiveReader?: OpenLegacyArchiveReader }
type HistoryWire = ReturnType<typeof parseWorkspaceHistorySnapshot>

/** A storage snapshot carries the same signed baseline a connected device would send. */
export async function receiveBlindReplicaHistory(context: ReceiveContext, id: string, document: Uint8Array, authorization: unknown,
  history: unknown, historyArchive?: unknown) {
  const { config, tincanban, owner, guardIdentity, readReplicaProgress } = context
  guardIdentity()
  if (id !== config.workspaceId) throw new Error("History baseline belongs to another workspace")
  const wire = parseWorkspaceHistorySnapshot(history)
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
      await adoptBlindHistory(context, wire, previous, ensureCurrent, basis => merge(document, authorization, basis))
    }
    await saveHistoryArchive?.()
    return "admitted"
  } finally { if (!cached) previous?.free() }
}

function isOlderHistory(wire: HistoryWire, previous: WasmVerifiedReceivedHistoryBaseline, id: string) {
  const { workspaceId, historyEpoch } = ownerHistorySnapshotRouting(wire)
  const active = previous.envelope() as { payload: { historyEpoch: number } }
  return workspaceId === id && historyEpoch !== undefined && historyEpoch < active.payload.historyEpoch
}

async function adoptBlindHistory(context: ReceiveContext, wire: HistoryWire,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined, ensureCurrent: () => Promise<void>,
  merge: (basis: WasmVerifiedReceivedHistoryBaseline) => Promise<void>) {
  const { config, tincanban, guardIdentity } = context
  const id = config.workspaceId
  const progress = await context.readReplicaProgress()
  guardIdentity()
  if (progress.pending) throw new Error("Confirm the saved storage upload before switching history")
  const record = await peerStore.getWorkspaceAuthority(id) ?? await peerStore.getWorkspaceCredential(id)
  guardIdentity()
  const trustedScopeAuthority = record?.scopeAuthoritySnapshot
  const archive = "basis" in wire ? {
    wire, reader: legacyHistoryReader(wire, config),
    fetch: { download: createArchiveRemote(config, { fetch: context.scopeFetch, ensureCurrent }).download, ensureCurrent } satisfies HistoryBaselineFetchPort,
  } : undefined
  const candidate = archive
    ? await archive.reader.receive({ trustedScopeAuthority, previous, fetch: archive.fetch, ensureCurrent: guardIdentity })
    : verifyOwnerHistorySnapshot(wire as Exclude<HistoryWire, { basis: unknown }>, id, trustedScopeAuthority, previous, guardIdentity)
  let adopted = false
  try {
    await activatePeerBrowserHistoryBaseline({ workspaceId: id, candidate, tincanban, ensureCurrent: guardIdentity,
      ...(archive ? { archive: { wire: archive.wire, coversHeads: heads => archive.reader.coversHeads(candidate, heads, archive.fetch) } } : {}) })
    adopted = true
    await ensureCurrent()
    await merge(candidate)
  } finally { if (!adopted) candidate.free() }
}

async function prepareHistoryArchiveReceipt(context: ReceiveContext, wire: HistoryWire, value: unknown) {
  if (value === undefined) return
  const { config, owner, guardIdentity, readReplicaProgress } = context
  const { capturePeerHistoryBackup } = await import("../product-replica")
  const { createPeerHistoryBackupRepository } = await import("./peerHistoryBackupRepository")
  const { workspaceId, baselineId } = ownerHistorySnapshotRouting(wire)
  if (workspaceId !== config.workspaceId || "basis" in wire) throw new Error("Portable archive requires an owner-attested history baseline")
  const route = capturePeerHistoryBackup(value, workspaceId, baselineId)
  return async () => {
    await readReplicaProgress()
    guardIdentity()
    await createPeerHistoryBackupRepository(owner, config, guardIdentity).write(baselineId, route)
  }
}
