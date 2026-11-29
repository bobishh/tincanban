import { canonicalizeJson, sha256Base64Url, signEnvelope, verifyEnvelope, type SignedEnvelope } from "../../../src/domain/identityCrypto";
import type { LocalProfile } from "../../../src/domain/identity";
import type { WorkspaceAdmissionResult } from "../../../src/product-replica";
import { workspaceAdmissionPolicy } from "../../../src/product-replica/admissionPolicy";

declare const __TINCANBAN_BUILD_COMMIT__: string;

type Classification = Pick<WorkspaceAdmissionResult, "decisions">;
type Checkpoint = { kind: "automation-admission-checkpoint"; inputHash: string };
export type ReplicaAdmissionCache = SignedEnvelope<Checkpoint & (
  { version: 1; classification: Classification } |
  { version: 2; classification: Classification & { authorizedHeads: string[] } }
)>;

function inputHash(policy: string, evidence: unknown) {
  return sha256Base64Url(new TextEncoder().encode(canonicalizeJson({
    purpose: "local-automation-admission", policy, evidence,
  })));
}

export async function sealReplicaAdmission(nativePolicy: string, profile: LocalProfile, evidence: unknown,
  admission: WorkspaceAdmissionResult): Promise<ReplicaAdmissionCache | undefined> {
  if (admission.pendingHashes.length || admission.quarantinedHashes.length ||
      admission.neededHashes.length !== admission.decisions.length) return undefined;
  const hash = await inputHash(`${nativePolicy}:${workspaceAdmissionPolicy}`, evidence);
  const classification = { decisions: admission.decisions, authorizedHeads: admission.authorizedHeads };
  return signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "automation-admission-checkpoint", version: 2,
    inputHash: hash, classification }, profile.device.deviceId);
}

/** A peer-supplied marker cannot substitute for a locally sealed classification. */
export async function openReplicaAdmission(nativePolicy: string, profile: LocalProfile, evidence: unknown,
  cache: ReplicaAdmissionCache | undefined): Promise<(Classification & { authorizedHeads?: string[] }) | undefined> {
  if (!cache || cache.payload?.kind !== "automation-admission-checkpoint" ||
    cache.signerKeyId !== profile.device.deviceId) return undefined;
  const { version, classification } = cache.payload;
  const policy = version === 2 ? workspaceAdmissionPolicy
    : version === 1 && typeof __TINCANBAN_BUILD_COMMIT__ !== "undefined" ? __TINCANBAN_BUILD_COMMIT__ : undefined;
  if (!policy || !Array.isArray(classification?.decisions) ||
    classification.decisions.some(decision => !decision || typeof decision.hash !== "string" || decision.status?.type !== "admitted") ||
    version === 2 && (!("authorizedHeads" in classification) || !Array.isArray(classification.authorizedHeads))) return undefined;
  const hash = await inputHash(`${nativePolicy}:${policy}`, evidence);
  if (hash !== cache.payload.inputHash) return undefined;
  return await verifyEnvelope(cache, profile.device.publicKey) ? cache.payload.classification : undefined;
}
