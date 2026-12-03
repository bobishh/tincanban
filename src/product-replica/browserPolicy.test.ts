import { expect, test } from "vitest"
import { WasmStateCore as SdkStateCore } from "@meta-uber/mesh-transport/wasm"
import { WasmStateCore, WasmTincanbanAdmission } from "../vendor/browser-policy/tincanban_browser_policy.js"
import fixture from "../../vendor/meta-mesh/packages/mesh-replication/fixtures/history-capture-v1.json"
import type { AdmissionPlan } from "./workspaceAdmission"

test("Given signed archive evidence, when Tincanban admits it, then use one WASM module and retain the original decisions", () => {
  expect(SdkStateCore).toBe(WasmStateCore)
  expect(Object.hasOwn(WasmStateCore, "evaluateCausalAdmission")).toBe(false)
  expect(WasmTincanbanAdmission.causalAdmissionPolicyId()).toBe("mesh-causal-admission@4")
  const decode = (value: string) => new Uint8Array(Buffer.from(value, "base64url"))
  const parse = (value: string): unknown => JSON.parse(Buffer.from(decode(value)).toString("utf8"))
  const { originals, expected } = fixture
  const plan = WasmTincanbanAdmission.evaluateCausalAdmission({
    snapshot: { ...parse(originals.control) as Record<string, unknown>, document: decode(originals.document) },
    records: originals.authorizations.map(parse),
    pendingChangeBytes: originals.pending.map(decode),
    nowMs: 0,
  }) as AdmissionPlan
  expect(plan.authorizedDocument).toBeInstanceOf(Uint8Array)
  expect(plan.decisions).toContainEqual({ hash: expected.admittedHash, status: { type: "admitted", role: "owner" } })
  expect(plan.decisions).toContainEqual({ hash: expected.quarantinedHash,
    status: { type: "quarantined", reason: expect.any(String) } })
})
