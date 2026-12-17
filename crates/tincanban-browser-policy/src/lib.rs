//! Browser bindings for the application content rules and the MetaMesh protocol.

#![cfg(target_family = "wasm")]

use meta_mesh_policy::state::{
    causal_extension_to_value, causal_plan_to_value, js_error, strict_causal_input,
    strict_protocol_value,
};
pub use meta_mesh_policy::*;
use tincanban_authority::{TincanbanAuthority, causal_policy};
use wasm_bindgen::prelude::*;

meta_mesh_workspace::export_workspace_policy!(TincanbanAuthority::default);

#[wasm_bindgen]
pub fn workspace_recovery_evidence_digest(checkpoint: &str) -> Result<String, JsValue> {
    meta_mesh_workspace::wasm::recovery_evidence_digest(checkpoint).map_err(js_error)
}

#[wasm_bindgen]
pub struct WasmTincanbanAdmission;

#[wasm_bindgen]
impl WasmTincanbanAdmission {
    #[wasm_bindgen(js_name = causalAdmissionPolicyId)]
    pub fn causal_admission_policy_id() -> String {
        causal_policy::HISTORY_POLICY.current.into()
    }

    #[wasm_bindgen(js_name = evaluateCausalAdmission)]
    pub fn evaluate_causal_admission(raw: JsValue) -> Result<JsValue, JsValue> {
        let plan = causal_policy::evaluate(strict_causal_input(raw)?).map_err(js_error)?;
        causal_plan_to_value(plan)
    }

    #[wasm_bindgen(js_name = evaluateCausalAdmissionFromFrontier)]
    pub fn evaluate_causal_admission_from_frontier(
        frontier: JsValue,
        raw: JsValue,
    ) -> Result<JsValue, JsValue> {
        let extension = causal_policy::evaluate_frontier(
            strict_protocol_value(frontier)?,
            strict_causal_input(raw)?,
        )
        .map_err(js_error)?;
        causal_extension_to_value(extension)
    }

    #[wasm_bindgen(js_name = admitTail)]
    pub fn admit_tail(
        basis: &WasmVerifiedReceivedHistoryBaseline,
        raw: JsValue,
    ) -> Result<JsValue, JsValue> {
        let plan = causal_policy::admit_tail(basis.verified_basis(), strict_causal_input(raw)?)
            .map_err(js_error)?;
        causal_plan_to_value(plan)
    }
}
