import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { parseOwnerHistorySnapshot, verifyOwnerHistorySnapshot } from "../product-replica"
import { peerStore } from "./peerStore"
import { mergeCurrentBlindHistory } from "./blindCurrentHistory"
import { activatePeerBrowserHistoryBaseline } from "./browserPeerHistoryBaselineReceive"
import type { BlindReplicaConfig } from "./blindReplication"
import type { getPrivateReplicaProgress } from "./privateReplicaRepository"

export type ReceiveContext = { config: BlindReplicaConfig; tincanban: ReturnType<typeof useTincanban>; owner: string
  guardIdentity: () => void; readReplicaProgress: () => ReturnType<typeof getPrivateReplicaProgress> }

/** A storage snapshot carries the same signed baseline a connected device would send. */
export async function receiveBlindReplicaHistory(context: ReceiveContext, id: string, document: Uint8Array, authorization: unknown, history: unknown) {
  const { config, tincanban, owner, guardIdentity, readReplicaProgress } = context
  guardIdentity()
  if (id !== config.workspaceId) throw new Error("History baseline belongs to another workspace")
  const wire = parseOwnerHistorySnapshot(history)
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const cached = await defaultStorage.getVerifiedReceivedHistoryBaseline(id, guardIdentity)
  const previous = cached ?? await reverifyActiveHistoryForWorkspace(id, owner, guardIdentity) ?? undefined
  try {
    const ensureCurrent = async () => { guardIdentity(); await readReplicaProgress(); guardIdentity() }
    const merge = (bytes: Uint8Array, evidence: unknown, basis: NonNullable<typeof previous>) =>
      tincanban.mergeAuthorizedWorkspace(id, bytes, evidence, undefined, basis)
    if (await mergeCurrentBlindHistory({ previous, signedJson: wire.signedJson, document, authorization, ensureCurrent, merge })) return

    const progress = await readReplicaProgress()
    guardIdentity()
    if (progress.pending) throw new Error("Confirm the saved storage upload before switching history")
    const record = await peerStore.getWorkspaceAuthority(id) ?? await peerStore.getWorkspaceCredential(id)
    guardIdentity()
    const candidate = verifyOwnerHistorySnapshot(wire, id, record?.scopeAuthoritySnapshot, previous, guardIdentity)
    let adopted = false
    try {
      await activatePeerBrowserHistoryBaseline({ workspaceId: id, candidate, tincanban, ensureCurrent: guardIdentity })
      adopted = true
      await ensureCurrent()
      await merge(document, authorization, candidate)
    } finally { if (!adopted) candidate.free() }
  } finally { if (!cached) previous?.free() }
}
