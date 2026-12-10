//! Browser bindings for the application content rules and the MetaMesh protocol.

#![cfg(target_family = "wasm")]

use meta_mesh_policy::state::{
    WasmVerifiedHistoryPreparation, causal_extension_to_value, causal_plan_to_value, js_error,
    strict_causal_input, strict_protocol_value, to_value,
};
pub use meta_mesh_policy::*;
use tincanban_authority::{TincanbanAuthority, causal_policy};
use wasm_bindgen::prelude::*;

meta_mesh_workspace::export_workspace_policy!(TincanbanAuthority::default);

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

    #[wasm_bindgen(js_name = validateAuthoredAutomationChange)]
    pub fn validate_authored_automation_change(
        base_document: &[u8],
        raw: JsValue,
    ) -> Result<JsValue, JsValue> {
        let proof =
            causal_policy::validate_authored_automation(base_document, strict_causal_input(raw)?)
                .map_err(js_error)?;
        to_value(&proof)
    }

    #[wasm_bindgen(js_name = prepareWorkspaceHistory)]
    pub fn prepare_workspace_history(
        source: JsValue,
        signer: JsValue,
    ) -> Result<WasmVerifiedHistoryPreparation, JsValue> {
        prepare_workspace_history(source, signer, None)
    }

    #[wasm_bindgen(js_name = prepareWorkspaceHistoryFromBasis)]
    pub fn prepare_workspace_history_from_basis(
        source: JsValue,
        signer: JsValue,
        basis: &WasmVerifiedReceivedHistoryBaseline,
    ) -> Result<WasmVerifiedHistoryPreparation, JsValue> {
        prepare_workspace_history(source, signer, Some(basis))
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

fn prepare_workspace_history(
    source: JsValue,
    signer: JsValue,
    basis: Option<&WasmVerifiedReceivedHistoryBaseline>,
) -> Result<WasmVerifiedHistoryPreparation, JsValue> {
    let prepared = causal_policy::prepare_history(
        strict_causal_input(source)?,
        strict_protocol_value(signer)?,
        basis.map(WasmVerifiedReceivedHistoryBaseline::verified_basis),
    )
    .map_err(js_error)?;
    Ok(WasmVerifiedHistoryPreparation::from_verified(prepared))
}
