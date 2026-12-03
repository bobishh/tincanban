import type { RustStateCore } from "@meta-uber/mesh-replication/runtime"
import { WasmTincanbanAdmission } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { OwnerReconnectAdmissionInput } from "@meta-uber/mesh-workspace"
import { computeWorkspaceAdmission, runWorkspaceAdmissionPolicy, type AdmissionPlan, type WorkspaceAdmissionSource } from "./workspaceAdmission"

type ImportPolicy = Pick<RustStateCore, "authorizationRecordPages" | "prepareWriteEvidence"> & {
  evaluateCausalAdmission?(input: unknown): unknown
}

/** Establish admission for history for which this device has no verified frontier. */
export function importWorkspaceHistory(input: WorkspaceAdmissionSource, policy: ImportPolicy) {
  if (input.receivedBasis) return computeWorkspaceAdmission({ ...input,
    history: { kind: "basis", basis: input.receivedBasis } }, policy)
  return runWorkspaceAdmissionPolicy(input, policy, (_authority, raw) => ({
    plan: (policy.evaluateCausalAdmission?.(raw) ?? WasmTincanbanAdmission.evaluateCausalAdmission(raw)) as AdmissionPlan,
  }))
}

/** Reconnect imports only a complete history authenticated by the offer. */
export function admitOwnerReconnectHistory(input: OwnerReconnectAdmissionInput): boolean {
  const plan = WasmTincanbanAdmission.evaluateCausalAdmission(input) as AdmissionPlan
  return plan.decisions.every(decision => decision.status.type === "admitted")
}
