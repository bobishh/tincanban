import { legacyHistoryReader, ownerHistorySnapshotRouting, resolveOwnerHistorySnapshot, verifyOwnerHistorySnapshot,
  type HistoryBaselineFetchPort, type StorageHistorySnapshot, type WireHistoryBaseline } from "../product-replica"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { activatePeerBrowserHistoryBaseline } from "./browserPeerHistoryBaselineReceive"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { readStoredWorkspaceBytes } from "./historyCheckpointVerification"
import { peerStore } from "./peerStore"
import { WorkspaceUnavailableError } from "../workspaceAvailability"
import type { BlindReplicaConfig } from "./blindReplication"
import type { RustyHistoryBackupStorage } from "./peerHistoryBackupWorkerOperation"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"

export type RustyHistoryReceiveSource = { personId: string; config: BlindReplicaConfig; wire: StorageHistorySnapshot; historyArchive: unknown }
export type RustyHistoryReceiveStorage = Pick<RustyHistoryBackupStorage, "prepare" | "guard" | "download">
export type RustyHistoryReceiveRequest = RustyHistoryReceiveSource & { kind: "rusty-history-receive"; storage: MessagePort }
export type RustyHistoryReceiveResult = { state: "older" } | { state: "reused" | "adopted"; baselineId: string }

const identity = (proof: WasmVerifiedReceivedHistoryBaseline) =>
  (proof.envelope() as { payload: { baselineId: string; historyEpoch: number } }).payload

export async function receiveStoredRustyHistory(input: RustyHistoryReceiveSource,
  storage: RustyHistoryReceiveStorage): Promise<RustyHistoryReceiveResult> {
  const { config, wire, personId } = input
  const { workspaceId } = config
  await storage.guard()
  const routing = ownerHistorySnapshotRouting(wire)
  if (routing.workspaceId !== workspaceId || !routing.baselineId) throw new Error("History baseline belongs to another workspace")
  const previous = await reverifyActiveHistoryForWorkspace(workspaceId, personId, () => {})
  try {
    if (previous && sameAttestation(previous, wire.signedJson)) return { state: "reused", baselineId: identity(previous).baselineId }
    if (previous && routing.historyEpoch !== undefined && routing.historyEpoch < identity(previous).historyEpoch) return { state: "older" }
    await storage.prepare()
    return await activateRustyHistory(input, previous ?? undefined, storage)
  } finally { previous?.free() }
}

function sameAttestation(previous: WasmVerifiedReceivedHistoryBaseline, signedJson: string) {
  const signed = decodeBlindBytes(signedJson), verified = previous.originalJson()
  return signed.length === verified.length && signed.every((byte, index) => byte === verified[index])
}

async function activateRustyHistory({ config, wire, historyArchive }: RustyHistoryReceiveSource,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined, storage: RustyHistoryReceiveStorage): Promise<RustyHistoryReceiveResult> {
  const { workspaceId } = config
  const trusted = (await peerStore.getWorkspaceAuthority(workspaceId) ?? await peerStore.getWorkspaceCredential(workspaceId))?.scopeAuthoritySnapshot
  const guard = () => {}
  const fetch: HistoryBaselineFetchPort = { download: objectId => storage.download(config, objectId), ensureCurrent: storage.guard }
  let candidate: WasmVerifiedReceivedHistoryBaseline
  let archive: { wire: WireHistoryBaseline; coversHeads: (heads: readonly string[]) => Promise<boolean> } | undefined
  if ("basis" in wire) {
    const reader = legacyHistoryReader(wire, config)
    candidate = await reader.receive({ trustedScopeAuthority: trusted, previous, fetch, ensureCurrent: guard })
    archive = { wire, coversHeads: heads => reader.coversHeads(candidate, heads, fetch) }
  } else {
    const resolved = await resolveOwnerHistorySnapshot(wire, historyArchive, config, "kind" in wire ? fetch : undefined, guard)
    candidate = verifyOwnerHistorySnapshot(resolved, workspaceId, trusted, previous, guard)
  }
  let adopted = false
  try {
    await activatePeerBrowserHistoryBaseline({ workspaceId, candidate, ensureCurrent: guard, beforeActivate: async () => { await storage.prepare() },
      expectedPreviousBaselineId: previous ? identity(previous).baselineId : null,
      tincanban: { readWorkspaceBytes: async id => {
        const bytes = await readStoredWorkspaceBytes(id)
        if (!bytes) throw new WorkspaceUnavailableError()
        return bytes
      } }, archive })
    adopted = true
    return { state: "adopted", baselineId: identity(candidate).baselineId }
  } finally { if (!adopted) candidate.free() }
}
