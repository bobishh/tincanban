import { initSync } from "@meta-uber/mesh-transport/wasm";
import policy from "../../../vendor/meta-mesh/packages/mesh-transport/wasm/policy/meta_mesh_policy_bg.wasm";

// Rusty-only participants also verify the certificates on signed chat records.
initSync({ module: policy });

export const engineCapabilities = { email: 1, jobDiscovery: 1, chat: 1, leadDiscussions: 1 } as const;

export { createParticipant } from "./participant";
export { handleAutomationInstanceApi } from "../../../workers/automation/src/automationInstanceApi";
export { handleApplicationReviewApi } from "../../../workers/automation/src/applicationReviewApi";
export { handleOwnerApi } from "../../../workers/automation/src/ownerApi";

export { automationAccessFailure } from "../../../workers/automation/src/replica";
