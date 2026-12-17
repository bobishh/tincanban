import { prepareInvitationSet, type InvitationAuthorityPlan, type WorkspaceGrant } from "@meta-uber/mesh-workspace"
import { canonicalizeJson, sha256Base64Url, type LocalProfile } from "../../domain/identity"
import type { MeshWorkspaceEnvelope } from "./workspaceConnectionState"

type InvitationBasis = { revision: string | null; previousCredential: unknown | null; previousAuthority: unknown | null; peers: unknown[] }
export type InvitationCommitPort = {
  read(workspaceId: string): Promise<InvitationBasis>
  commit(workspaceId: string, revision: string | null, plan: InvitationAuthorityPlan, operationId: string): Promise<"committed" | "unchanged" | "stale">
}

export async function prepareWorkspaceInvitation(input: { envelopes: MeshWorkspaceEnvelope[]; workspaceIds: string[];
  grants: WorkspaceGrant[]; profile: LocalProfile; port: InvitationCommitPort; now: number; assertActive(): void }) {
  const { port, profile, assertActive, now } = input
  const { envelopes, workspaceIds, grants } = structuredClone({ envelopes: input.envelopes, workspaceIds: input.workspaceIds, grants: input.grants })
  assertActive()
  const bases = await Promise.all(workspaceIds.map(id => port.read(id)))
  assertActive()
  // SDK admission validates the untrusted envelope and its certificate chain.
  const plans = await prepareInvitationSet({ envelopes: envelopes as Parameters<typeof prepareInvitationSet>[0]["envelopes"], workspaceIds, grants, bases,
    localPersonId: profile.identity.personId, localDeviceId: profile.device.deviceId, now })
  const operationIds = await Promise.all(workspaceIds.map(async id => sha256Base64Url(new TextEncoder().encode(canonicalizeJson({
    workspaceId: id, localPersonId: profile.identity.personId, localDeviceId: profile.device.deviceId,
    envelope: envelopes.find(envelope => envelope.workspaceId === id), grant: grants.find(grant => grant.payload.workspaceId === id),
  })))))
  return { entries: workspaceIds.map((workspaceId, index) => ({ workspaceId, plan: plans[index]!, revision: bases[index]!.revision })), async install() {
    for (let index = 0; index < workspaceIds.length; index++) {
      assertActive()
      const result = await port.commit(workspaceIds[index]!, bases[index]!.revision, plans[index]!, operationIds[index]!)
      if (result === "stale") throw new Error("Workspace authority changed during invitation")
      assertActive()
    }
  } }
}
