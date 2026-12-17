import type { LocalProfile } from "../../domain/identity"
import type { DeviceSyncState } from "./deviceSyncState"
import type { SyncNode, SyncTransport } from "./transport"
import type { WorkspaceSyncStore } from "./workspaceSyncStore"

export type PairingContext = {
  state: DeviceSyncState
  workspaceStore?: WorkspaceSyncStore
  availableWorkspaces: { id: string; title: string }[]
  workspaceOwner?: (id: string) => Promise<string>
  origin: () => string
  transport: SyncTransport
  getProfile: () => Promise<LocalProfile>
  nextRun: () => number
  currentRun: () => number
  pauseMesh: () => Promise<void>
  stopNode: (reason: string) => Promise<void>
  setNode: (node: SyncNode | undefined) => void
}
