import type { HistoryCaptureSigner, NativeHistorySource } from "./historyCheckpointSource"

export type HistoryArchiveRequest = {
  source: NativeHistorySource
  signer: HistoryCaptureSigner
  scope: unknown
  transitionId: string
  previousBaselineId: string | null
}

type PeerProposal = { kind: string; version: number; workspaceId: string; personId: string; deviceId: string;
  baselineId: string; historyEpoch: number; transitionId: string }

export type HistoryArchiveResult = { proposal: PeerProposal; document: Uint8Array; objects: Map<string, Uint8Array> }
export type HistoryCheckpointRequest = { workspaceId: string; ownerPersonId: string; checkStoredOwner: boolean; bytes?: Uint8Array }
export type HistoryCheckpointResult = "covered" | "incomplete" | "mismatch"
export type HistoryPressureRequest = { workspaceId: string; heads: string[]; baselineId: string | null; operationLimit: number }
export type HistoryPressureResult = "above-limit" | "below-limit" | "stale"

export type HistoryWorkerRequest = ({ kind: "archive" } & HistoryArchiveRequest) | ({ kind: "checkpoint" } & HistoryCheckpointRequest)
  | ({ kind: "pressure" } & HistoryPressureRequest)
type HistoryWorkerResult = HistoryArchiveResult | HistoryCheckpointResult | HistoryPressureResult
export type HistoryWorkerResponse = { result: HistoryWorkerResult } | { error: string }
