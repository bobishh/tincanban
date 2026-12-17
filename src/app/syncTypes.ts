export type { SyncStep } from "./peer/useDeviceSync";

export type { OwnerReconnectReview } from "./peer/deviceSyncState"

export interface SuccessionView {
  successorPersonId: string | null
  eligibleEditorPersonIds: string[]
  votes: Array<{ voterPersonId: string; candidatePersonId: string }>
  quorum: number
  conflicted: boolean
}
