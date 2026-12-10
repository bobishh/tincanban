import { activatePeerBrowserHistoryBaseline, receivePeerBrowserHistoryBaseline } from "./browserPeerHistoryBaselineReceive"
import { readStoredWorkspaceBytes } from "./historyCheckpointVerification"
import { callHistoryWorkerHost } from "./peerHistoryArchiveWorkerContract"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { WorkspaceBoundaryPendingError, WorkspaceUnavailableError } from "../workspaceAvailability"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import type { PeerHistoryObjectReader } from "./workspaceSetHistory"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"

export type PeerHistoryReceiveInput = {
  workspaceId: string; personId: string;
  descriptor: Parameters<PeerHistoryObjectReader["readDocument"]>[0]; baselineDocument: Uint8Array;
  invitationScope?: unknown; authorizeAncestor: boolean
}
export type PeerHistoryReceiveOperation =
  ({ kind: "peer-history-receive"; host: MessagePort } & PeerHistoryReceiveInput) |
  { kind: "peer-history-activate"; workspaceId: string; peerReceiveId: string; host: MessagePort } |
  { kind: "peer-history-release"; peerReceiveId: string }

type ReaderMethod = "readBaseline" | "read" | "readDocument" | "authorizeVerifiedHistoryAncestor"
export type PeerReceiveHostCall = { kind: "guard"; args: [] } |
  { [K in ReaderMethod]: { kind: K; args: Parameters<NonNullable<PeerHistoryObjectReader[K]>> } }[ReaderMethod]
type Pending = { workspaceId: string; coordinates: WorkerHistoryBasis; candidate: WasmVerifiedReceivedHistoryBaseline; adopted: boolean }
const pending = new Map<string, Pending>()
const ensureCurrent = () => {}

function storedRuntime(personId: string) {
  return {
    getCurrentProfile: () => ({ identity: { personId } }),
    async readWorkspaceBytes(id: string) {
      const bytes = await readStoredWorkspaceBytes(id)
      if (!bytes) throw new WorkspaceUnavailableError()
      return bytes
    },
  }
}

export async function runPeerHistoryReceive(request: PeerHistoryReceiveOperation): Promise<true | { peerReceive: WorkerHistoryBasis }> {
  if (request.kind === "peer-history-release") {
    pending.get(request.peerReceiveId)?.candidate.free()
    pending.delete(request.peerReceiveId)
    return true
  }
  const { host, workspaceId } = request
  const guard = () => callHistoryWorkerHost<void>(host, { kind: "guard", args: [] } satisfies PeerReceiveHostCall)
  try {
    await guard()
    if (request.kind === "peer-history-activate") {
      const entry = pending.get(request.peerReceiveId)
      if (!entry || entry.workspaceId !== workspaceId || entry.adopted) throw new WorkspaceBoundaryPendingError()
      await activatePeerBrowserHistoryBaseline({ workspaceId, candidate: entry.candidate,
        tincanban: storedRuntime(entry.coordinates.personId), ensureCurrent, beforeActivate: guard, retainInCache: false,
        reader: workerReader(host, guard) })
      entry.adopted = true
      return true
    }
    return { peerReceive: await receivePeerHistory(request, guard) }
  } finally { host.close() }
}

async function receivePeerHistory(request: Extract<PeerHistoryReceiveOperation, { kind: "peer-history-receive" }>,
  guard: () => Promise<void>): Promise<WorkerHistoryBasis> {
  const { host, workspaceId, personId } = request
  const reader = { ...workerReader(host, guard),
    invitationScopeAuthority: id => id === workspaceId ? request.invitationScope : undefined,
    authorizeVerifiedHistoryAncestor: request.authorizeAncestor ? (...args) =>
      callHistoryWorkerHost(host, { kind: "authorizeVerifiedHistoryAncestor", args } satisfies PeerReceiveHostCall) : undefined,
  } satisfies PeerHistoryObjectReader
  const candidate = await receivePeerBrowserHistoryBaseline({ ...request, reader, tincanban: storedRuntime(personId), ensureCurrent })
  try {
    await guard()
    const identity = receivedHistoryBasisIdentity(candidate)
    if (typeof identity?.baselineId !== "string" || typeof identity.genesisHash !== "string") throw new WorkspaceBoundaryPendingError()
    const peerReceiveId = crypto.randomUUID()
    const coordinates = { baselineId: identity.baselineId, genesisHash: identity.genesisHash, personId, peerReceiveId }
    pending.set(peerReceiveId, { workspaceId, coordinates, candidate, adopted: false })
    return coordinates
  } catch (error) { candidate.free(); throw error }
}

function workerReader(host: MessagePort, guard: () => Promise<void>): PeerHistoryObjectReader {
  return {
    ensureCurrent: guard,
    readBaseline: (...args) => callHistoryWorkerHost(host, { kind: "readBaseline", args } satisfies PeerReceiveHostCall),
    readDocument: (...args) => callHistoryWorkerHost(host, { kind: "readDocument", args } satisfies PeerReceiveHostCall),
    read: (...args) => callHistoryWorkerHost(host, { kind: "read", args } satisfies PeerReceiveHostCall),
  }
}

export function borrowPeerHistoryReceive(workspaceId: string, coordinates: WorkerHistoryBasis) {
  const entry = coordinates.peerReceiveId && pending.get(coordinates.peerReceiveId)
  if (!entry || entry.workspaceId !== workspaceId || entry.coordinates.personId !== coordinates.personId ||
      entry.coordinates.baselineId !== coordinates.baselineId || entry.coordinates.genesisHash !== coordinates.genesisHash) {
    throw new WorkspaceBoundaryPendingError()
  }
  return entry.candidate
}
