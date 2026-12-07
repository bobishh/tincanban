import type { HistoryCaptureSigner, NativeHistorySource } from "./historyCheckpointSource"
import type { WorkspaceHistorySnapshot } from "../product-replica"
import type { RustyHistoryBackupRequest, RustyHistoryBackupResult, RustyHistorySnapshotRequest,
  RustyHistorySnapshotResult } from "./peerHistoryBackupWorkerOperation"
import type { RustyHistoryReceiveRequest, RustyHistoryReceiveResult } from "./rustyHistoryReceiveWorkerOperation"
import type { OfflineRustyHistory } from "./historyBaselineStartup"
import type { BlindReplicaConfig } from "./blindReplication"

export type HistoryArchiveRequest = {
  source: NativeHistorySource
  signer: HistoryCaptureSigner
  scope: unknown
  transitionId: string
  previousBaselineId: string | null
}

export type PeerHistoryProposal = { kind: string; version: number; workspaceId: string; personId: string; deviceId: string;
  baselineId: string; historyEpoch: number; transitionId: string }

export type HistoryArchiveHost = { sign(proposal: PeerHistoryProposal): Promise<Uint8Array>; guard(): Promise<void> }
export type HistoryArchiveHostSign = { kind: "sign"; args: [PeerHistoryProposal] }
export type HistoryArchiveJob = HistoryArchiveRequest & { kind: "archive"; storage: MessagePort }
export type HistoryArchiveTransition = { workspaceId: string; transitionId: string; previousBaselineId: string | null }
export type HistoryCheckpointRequest = { workspaceId: string; ownerPersonId: string; checkStoredOwner: boolean; bytes?: Uint8Array }
export type HistoryCheckpointResult = "covered" | "incomplete" | "mismatch"
export type HistoryPressureRequest = { workspaceId: string; heads: string[]; baselineId: string | null; operationLimit: number }
export type HistoryPressureResult = "above-limit" | "below-limit" | "stale"

export type HistoryWorkerRequest = HistoryArchiveJob | ({ kind: "checkpoint" } & HistoryCheckpointRequest)
  | ({ kind: "pressure" } & HistoryPressureRequest) | RustyHistoryBackupRequest | RustyHistorySnapshotRequest
  | RustyHistoryReceiveRequest
  | ({ kind: "peer-history-transition" } & HistoryArchiveTransition)
  | { kind: "rusty-history-disconnect"; config: BlindReplicaConfig }
  | { kind: "stored-owner-history"; workspaceId: string }
export type HistoryWorkerResult = "archived" | HistoryCheckpointResult | HistoryPressureResult |
  RustyHistoryBackupResult | RustyHistorySnapshotResult | { storedOwnerHistory: WorkspaceHistorySnapshot | undefined }
  | { receivedRustyHistory: RustyHistoryReceiveResult }
  | { offlineRustyHistory: OfflineRustyHistory | undefined }
  | { archiveTransitionActive: boolean }
export type HistoryWorkerResponse = { result: HistoryWorkerResult } | { error: string }

export type HistoryHostReply = { result: unknown } | { error: string }

export async function callHistoryWorkerHost<T>(port: MessagePort, request: unknown): Promise<T> {
  const channel = new MessageChannel()
  try {
    return await new Promise<T>((resolve, reject) => {
      channel.port1.onmessage = ({ data }: MessageEvent<HistoryHostReply>) => {
        if ("error" in data) reject(new Error(data.error))
        else resolve(data.result as T)
      }
      channel.port1.onmessageerror = () => reject(new Error("History worker host reply could not be decoded"))
      port.postMessage(request, [channel.port2])
    })
  } finally { channel.port1.close(); channel.port2.close() }
}
