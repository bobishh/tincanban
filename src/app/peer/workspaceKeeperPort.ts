import type { BrowserWorkspaceRuntime, WorkspaceRevocation } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import type { LocalProfile } from "../../domain/identity"
import { canonicalizeJson } from "../../domain/identity"
import { defaultStorage } from "../../storage"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"
import { exportWorkspaceProof } from "../../runtime/workspaceDocumentWorkerClient"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { revokeWorkspaceParticipant } from "./workspaceOwnerRevocation"
import type { MeshPeerView } from "./workspaceConnectionState"
import { admittedKeeperMembers, keeperGrantForGeneration } from "./workspaceKeeperGrant"

/** Keeper proofs are exported from admitted SDK checkpoints, fenced to one revision. */
export function createWorkspaceKeeperPort(input: { runtimes: ReadonlyMap<string, BrowserWorkspaceRuntime<WorkspaceDocumentV2>>;
  profile: LocalProfile; peers(): MeshPeerView[]; assertActive(): void }) {
  const runtime = (workspaceId: string) => {
    const value = input.runtimes.get(workspaceId)
    if (!value) throw new Error("Keeper workspace session is unavailable")
    return value
  }
  async function capture(workspaceId: string) {
    input.assertActive()
    await assertPeerAuthorityCurrent(workspaceId)
    const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
    const { authority } = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: input.profile.identity.personId })
    if (authority.currentOwner.personId !== input.profile.identity.personId || authority.currentOwner.publicKey !== input.profile.identity.publicKey) {
      throw new Error("Current workspace owner authority is unavailable")
    }
    const proof = await exportWorkspaceProof(workspaceId, input.profile.identity)
    input.assertActive()
    await assertPeerAuthorityCurrent(workspaceId)
    if (await defaultStorage.readWorkspaceRevision(workspaceId) !== revision) throw new Error("Workspace changed while exporting keeper proof")
    return { proof, authority }
  }
  return {
    async views() { return structuredClone(input.peers()) },
    async revokePerson(workspaceId: string, personId: string, expectedGrantEpoch?: number) {
      await revokeWorkspaceParticipant({ workspaceId, personId, profile: input.profile, runtime: runtime(workspaceId),
        expectedGrantEpoch, assertActive: input.assertActive })
    },
    async captureKeeperGrantScopeProofs(workspaceIds: string[], personId: string) {
      return Promise.all(workspaceIds.map(async workspaceId => {
        const members = admittedKeeperMembers(await runtime(workspaceId).admittedMemberGrants(personId))
        const grant = keeperGrantForGeneration(members, workspaceId, personId)
        const { proof } = await capture(workspaceId)
        const current = keeperGrantForGeneration(admittedKeeperMembers(await runtime(workspaceId).admittedMemberGrants(personId)),
          workspaceId, personId, grant.payload.accessEpoch ?? 1)
        if (canonicalizeJson(current) !== canonicalizeJson(grant)) throw new Error("Keeper grant changed while exporting proof")
        return { ...proof, grant }
      }))
    },
    async captureRevocationCompletionScopes(workspaceIds: string[], personId: string) {
      return Promise.all(workspaceIds.map(async workspaceId => {
        const { proof, authority } = await capture(workspaceId)
        if (!(authority.revocations as WorkspaceRevocation[]).some(record => record.payload.personId === personId)) throw new Error("Keeper revocation evidence is unavailable")
        return proof
      }))
    },
  }
}
export type WorkspaceKeeperPort = ReturnType<typeof createWorkspaceKeeperPort>
