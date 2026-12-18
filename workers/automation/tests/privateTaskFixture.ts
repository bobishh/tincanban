import * as Automerge from "@automerge/automerge/slim";
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica";
import { signEnvelope, type LocalProfile } from "@meta-uber/mesh-identity";
import { createWorkspaceDoc } from "../../../src/test/boardFixture";
import { executeCommand } from "../../../src/domain/commands";
import { prepareAutomationActivation, type AutomationWorkerIdentity } from "../../../src/app/automation";
import { resolveSigningContext } from "../../../src/domain/signingContext";

export function ownerContext(profile: LocalProfile, purpose: string, binding: Record<string, string | number>) {
  const authorityRevision = "task-owner";
  return resolveSigningContext({ profile, certificates: [profile.certificate], purpose, binding, authorityRevision,
    current: async () => ({ personId: profile.identity.personId, deviceId: profile.device.deviceId, authorityRevision }) });
}

export async function privateTaskApproval(owner: LocalProfile, workspaceId: string, worker: AutomationWorkerIdentity) {
  const doc = Automerge.from(createWorkspaceDoc(workspaceId, "Tasks", owner.identity.personId, "blank"));
  try {
    const inbox = Object.values(doc.entities).find(entity => entity.kind === "column")!;
    const currentOwner = { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates: [owner.certificate] };
    const authority = { currentOwner, genesisOwner: currentOwner, currentEpoch: 1, genesisEpoch: 1,
      ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] };
    const { grant, bindings, definition } = await prepareAutomationActivation({
      profile: owner, worker, doc, bytes: Automerge.save(doc), authorization: { version: 1, authority, records: [] },
      configuration: { name: "Tasks", type: "private-task", typeVersion: 1, parameters: {} },
      blind: { workspaceId }, membership: true, expiresAt: Date.now() + 60_000, inboxColumnId: inbox.id,
    });
    if (bindings.columns.inbox === undefined || !grant.payload.automation || !("membership" in grant.payload.automation)) {
      throw new Error("Missing task membership");
    }
    const added = await executeCommand(doc, { kind: "createAutomation", definition: definition.payload,
      approval: JSON.stringify({ definition, grant }), executor: { origin: worker.origin, personId: worker.personId } }, owner, undefined, undefined,
      (purpose, binding) => ownerContext(owner, purpose, binding));
    if (!added.ok) throw new Error(added.error.message);
    const approved = added.value.newDoc;
    try {
      const signed = await signEnvelope(owner.privateKeys.devicePrivateKey,
        { kind: "workspace-changes" as const, version: 1 as const, workspaceId,
          hashes: Automerge.getChangesMetaSince(approved, []).map(change => change.hash),
          personId: owner.identity.personId, deviceId: owner.device.deviceId }, owner.device.deviceId);
      const authorization = { version: 1 as const, authority, records: [{ signed, publicKey: currentOwner.publicKey,
        certificates: currentOwner.certificates, ownerPublicKey: currentOwner.publicKey, ownerCertificates: currentOwner.certificates }] };
      return { workspaceId, version: 2 as const, grant, bindings, definition,
        initial: { document: encodeBlindBytes(Automerge.save(approved)), authorization } };
    } finally { Automerge.free(approved); }
  } finally { Automerge.free(doc); }
}
