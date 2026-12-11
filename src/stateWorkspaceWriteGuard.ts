import type { LocalProfile } from "./domain/identity"
import { stateRuntime } from "./stateContext"
import { assertWorkspaceNotDeparting } from "./storageWorkspaceDeparture"
import { workspaceWritesBlocked } from "./sync/changeAuthorization"
import { peerStore } from "./sync/peerStore"

export class WorkspaceAdmissionInProgress extends Error {
  constructor(readonly checking: Promise<void>) {
    super("Saved board is still being checked. Try again when checks finish.")
  }
}

export function assertWorkspaceAdmissionReady(workspaceId: string): void {
  const checking = stateRuntime.workspaceAdmissionChecks.get(workspaceId)
  if (checking) throw new WorkspaceAdmissionInProgress(checking)
}

export function checkWorkspaceCommandAdmission(workspaceId: string, profile: LocalProfile, followsSelection: boolean): void | Promise<void> {
  const admission = stateRuntime.workspaceAdmissionChecks.get(workspaceId)
  if (!admission || stateRuntime.workspaceSelectionPending !== null) return assertWorkspaceAdmissionReady(workspaceId)
  const selection = stateRuntime.workspaceSelectionVersion
  return admission.then(() => {
    if (!stateRuntime.ready.value || stateRuntime.currentProfile !== profile ||
        (followsSelection && selection !== stateRuntime.workspaceSelectionVersion)) {
      throw new Error("Workspace or Identity changed. Retry the edit.")
    }
    assertWorkspaceAdmissionReady(workspaceId)
  })
}

export async function assertWorkspaceWritesAllowed(workspaceId?: string): Promise<void> {
  if (!workspaceId) return
  assertWorkspaceAdmissionReady(workspaceId)
  await assertWorkspaceWriteAuthorityAvailable(workspaceId)
}

export async function assertWorkspaceWriteAuthorityAvailable(workspaceId: string, personId = stateRuntime.currentProfile?.identity.personId): Promise<void> {
  await assertWorkspaceNotDeparting(workspaceId, personId)
  if (typeof indexedDB !== "undefined" && await peerStore.getPendingOwnershipTransfer(workspaceId))
    throw new Error("Ownership transfer is awaiting confirmation. Reconnect and retry the same recipient.")
  if (await workspaceWritesBlocked(workspaceId)) throw new Error("Workspace writes paused: conflicting ownership records")
}
