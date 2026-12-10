import { RustyResponseError, type inventoryRustyObjects, type RustyFetch } from "@meta-uber/mesh-replication/rusty-replica"
import type { LocalProfile } from "../domain/identity"
import type { BlindReplicaConfig } from "../product-replica"
import type { useTincanban } from "../state"
import { captureWorkspaceMirrorSnapshot } from "./browserWorkspaceEngine"

function isCheckpointConflict(error: unknown) {
  return error instanceof RustyResponseError && error.status === 409 && error.code === "checkpoint_conflict"
}

export function createWorkspaceMirrorCompaction(app: ReturnType<typeof useTincanban>, config: BlindReplicaConfig,
  profile: LocalProfile, fetcher: RustyFetch, ensureCurrent: () => Promise<void>) {
  let unsupported = false
  let declinedSequence: number | undefined
  return async (inventory: Awaited<ReturnType<typeof inventoryRustyObjects>> | undefined) => {
    const sequence = inventory?.maxSequence
    if (config.boardAccess || unsupported || sequence === undefined || sequence === declinedSequence || (inventory?.objectCount ?? 0) < 8) return
    const { discoverBlindKeeper } = await import("./blindClient")
    const service = await discoverBlindKeeper(config.origin)
    await ensureCurrent()
    if (service.servicePublicKey !== config.servicePublicKey) throw new Error("Rusty checkpoint service pin changed")
    if (service.snapshotCheckpoints !== 1) { unsupported = true; return }
    const { checkpointAdmissionReady } = await import("./historyCheckpointSource")
    if (!await checkpointAdmissionReady(app, config.workspaceId)) return
    const object = await captureWorkspaceMirrorSnapshot(config.workspaceId, config.scopeId)
    if (!object) return
    const { prepareBlindCheckpoint, submitBlindCheckpoint } = await import("./blindCheckpoint")
    const request = await prepareBlindCheckpoint(config, object, sequence, profile, { ensureCurrent })
    await ensureCurrent()
    try { await submitBlindCheckpoint(config, request, fetcher) }
    catch (error) {
      if (!isCheckpointConflict(error)) throw error
      // Rusty can already have this deterministic snapshot or a newer inventory.
      declinedSequence = sequence
    }
  }
}
