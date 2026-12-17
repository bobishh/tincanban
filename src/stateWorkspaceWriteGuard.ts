import { stateRuntime } from "./stateContext"
import { workspaceWritesBlocked } from "./runtime/changeAuthorization"
import { peerStore } from "./app/peer/peerStore"

export async function assertWorkspaceWritesAllowed(workspaceId?: string, personId?: string): Promise<void> {
  if (!workspaceId) return
  await assertWorkspaceWriteAuthorityAvailable(workspaceId, personId)
}

export async function assertWorkspaceWriteAuthorityAvailable(workspaceId: string, personId = stateRuntime.currentProfile?.identity.personId): Promise<void> {
  if (!personId) throw new Error("Identity is unavailable for workspace recovery")
  await (await import("./recovery/pendingWorkspaceRecovery")).assertNoPendingWorkspaceRecovery(personId, workspaceId)
  if (typeof indexedDB !== "undefined" && await peerStore.getPendingOwnershipTransfer(workspaceId))
    throw new Error("Ownership transfer is awaiting confirmation. Reconnect and retry the same recipient.")
  if (await workspaceWritesBlocked(workspaceId)) throw new Error("Workspace writes paused: conflicting ownership records")
}
