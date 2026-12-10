import { WasmStateCore } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { computeWorkspaceAdmission } from "../product-replica"
import { importWorkspaceHistory } from "../product-replica/workspaceHistoryImport"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import type { WorkspaceAdmissionSource } from "../product-replica"

export type WorkerHistoryBasis = { baselineId: string; genesisHash: string; personId: string;
  peerReceiveId?: string }

export async function admitWorkspaceBasis(source: Omit<WorkspaceAdmissionSource, "receivedBasis">,
  coordinates: WorkerHistoryBasis, mode: "admission" | "import") {
  const basis = await openWorkerHistoryBasis(source.workspaceId, coordinates)
  const input = { ...source, now: Date.now() }
  try {
    if (mode === "import") return importWorkspaceHistory({ ...input, receivedBasis: basis }, WasmStateCore)
    return computeWorkspaceAdmission({ ...input, history: { kind: "basis", basis } }, WasmStateCore)
  } finally { basis.free() }
}

export async function openWorkerHistoryBasis(workspaceId: string, coordinates: WorkerHistoryBasis) {
  const [{ initializePolicyBrowserRuntime }, { reverifyActiveHistoryForWorkspace }] = await Promise.all([
    import("../iroh"), import("./historyBaselineStartup"),
  ])
  await initializePolicyBrowserRuntime()
  const basis = await reverifyActiveHistoryForWorkspace(workspaceId, coordinates.personId, () => {})
  const identity = receivedHistoryBasisIdentity(basis ?? undefined)
  if (!basis || identity?.baselineId !== coordinates.baselineId || identity.genesisHash !== coordinates.genesisHash) {
    basis?.free()
    throw new WorkspaceBoundaryPendingError()
  }
  return basis
}
