import type { RustStateCore } from "@meta-uber/mesh-replication/runtime"
import { computeWorkspaceAdmission, runWorkspaceAdmissionPolicy, type AdmissionPlan, type WorkspaceAdmissionSource } from "./workspaceAdmission"

type ImportPolicy = Pick<RustStateCore, "authorizationRecordPages" | "prepareWriteEvidence" | "evaluateCausalAdmission">

/** Establish admission for history for which this device has no verified frontier. */
export function importWorkspaceHistory(input: WorkspaceAdmissionSource, policy: ImportPolicy) {
  if (input.receivedBasis) return computeWorkspaceAdmission({ ...input,
    history: { kind: "basis", basis: input.receivedBasis } }, policy)
  return runWorkspaceAdmissionPolicy(input, policy, (_authority, raw) => ({
    plan: policy.evaluateCausalAdmission(raw) as AdmissionPlan,
  }))
}
