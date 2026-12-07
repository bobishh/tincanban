import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { computeWorkspaceAdmission } from "../product-replica"
import { importWorkspaceHistory } from "../product-replica/workspaceHistoryImport"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import type { WorkspaceAdmissionSource } from "../product-replica"
import type { readPendingPeerEvidence } from "./receivedHistoryCandidate"

export type WorkerHistoryBasis = { baselineId: string; genesisHash: string; personId: string;
  pending?: ReturnType<typeof readPendingPeerEvidence> }

export async function admitWorkspaceBasis(source: Omit<WorkspaceAdmissionSource, "receivedBasis">,
  coordinates: WorkerHistoryBasis, mode: "admission" | "import") {
  const basis = await openStoredBasis(source.workspaceId, coordinates)
  const input = { ...source, now: Date.now() }
  try {
    if (mode === "import") return importWorkspaceHistory({ ...input, receivedBasis: basis }, WasmStateCore)
    return computeWorkspaceAdmission({ ...input, history: { kind: "basis", basis } }, WasmStateCore)
  } finally { basis.free() }
}

async function openStoredBasis(workspaceId: string, coordinates: WorkerHistoryBasis) {
  const [{ initializePolicyBrowserRuntime }, { reverifyActiveHistoryForWorkspace }] = await Promise.all([
    import("../iroh"), import("./historyBaselineStartup"),
  ])
  await initializePolicyBrowserRuntime()
  const readActive = () => reverifyActiveHistoryForWorkspace(workspaceId, coordinates.personId, () => {})
  const basis = coordinates.pending ? await verifyPendingPeerBasis(coordinates.pending, readActive) : await readActive()
  const identity = receivedHistoryBasisIdentity(basis ?? undefined)
  if (!basis || identity?.baselineId !== coordinates.baselineId || identity.genesisHash !== coordinates.genesisHash) {
    basis?.free()
    throw new WorkspaceBoundaryPendingError()
  }
  return basis
}

async function verifyPendingPeerBasis(pending: NonNullable<WorkerHistoryBasis["pending"]>,
  readActive: () => Promise<WasmVerifiedReceivedHistoryBaseline | null>) {
  const { verifyPeerReceivedHistoryBaseline } = await import("./peerHistoryBaselineReceiver")
  const previous = pending.previousBaselineId ? await readActive() : null
  try {
    if (pending.previousBaselineId && receivedHistoryBasisIdentity(previous ?? undefined)?.baselineId !== pending.previousBaselineId) {
      throw new WorkspaceBoundaryPendingError()
    }
    return await verifyPeerReceivedHistoryBaseline({ signedJson: pending.signedJson, baselineDocument: pending.document,
      trustedScopeAuthority: pending.trustedScopeAuthority, previous, ensureCurrent: () => {},
      fetch: { ensureCurrent: () => {}, read: async objectId => pending.objects.get(objectId) } })
  } finally { previous?.free() }
}
