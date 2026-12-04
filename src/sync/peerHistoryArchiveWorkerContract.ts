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
export type HistoryArchiveResponse = { result: HistoryArchiveResult } | { error: string }
