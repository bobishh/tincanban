import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"

export type ReceivedWorkspaceBasis = WasmVerifiedReceivedHistoryBaseline | PeerHistoryReceiveTicket

export function releaseReceivedHistoryBasis(basis: ReceivedWorkspaceBasis, activated: boolean) {
  if (!activated || basis instanceof PeerHistoryReceiveTicket) basis.free()
}

/** A pending receive belongs to one worker and cannot be reopened as a Native handle in the window. */
export class PeerHistoryReceiveTicket {
  constructor(private readonly workspaceId: string, private readonly basis: WorkerHistoryBasis,
    private readonly activateReceive: () => Promise<void>, private readonly release: () => void) {}

  coordinates(workspaceId: string, personId: string): WorkerHistoryBasis {
    if (workspaceId !== this.workspaceId || personId !== this.basis.personId) throw new WorkspaceBoundaryPendingError()
    return this.basis
  }

  activate(workspaceId: string): Promise<void> {
    if (workspaceId !== this.workspaceId) throw new WorkspaceBoundaryPendingError()
    return this.activateReceive()
  }

  free() { this.release() }
}
