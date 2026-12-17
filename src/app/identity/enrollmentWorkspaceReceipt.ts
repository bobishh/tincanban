import type { DeviceEnrollmentInvitation } from "@meta-uber/mesh-pairing"
import { planSamePersonReceipt } from "@meta-uber/mesh-workspace"
import type { IdentityAuthorityView } from "@meta-uber/mesh-identity"
import type { LocalProfile } from "../../domain/identity"
import type { WorkspaceGrant } from "../../domain/model"
import { readWorkspaceRevisionRecord } from "../../storageJournal"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { readIdentityAuthorityView } from "./identityAuthorityStore"
import { createSamePersonWorkspaceAttestation } from "./enrollment"

/** Commit the signed public binding before offering one workspace to another Identity device. */
export async function recordEnrollmentWorkspaceReceipt(input: { workspaceId: string; genesisOwner: string;
  invite: DeviceEnrollmentInvitation; profile: LocalProfile; recipientDeviceId: string; recipientPublicKey: string;
  authorityView: IdentityAuthorityView; grant?: WorkspaceGrant; assertCurrent(): void; guard(): Promise<void> }) {
  const { workspaceId, profile, authorityView, assertCurrent } = input
  const ensureIdentity = async () => {
    await input.guard()
    if ((await readIdentityAuthorityView(profile.identity.personId))?.viewDigest !== authorityView.viewDigest) {
      throw new Error("Identity authority changed during workspace enrollment")
    }
    assertCurrent()
  }
  await ensureIdentity()
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: input.genesisOwner,
    assertActive: assertCurrent, notify: () => {}, handshake: () => undefined,
    connect: async () => { throw new Error("Enrollment receipt does not use peer transport") } })
  if (!runtime) throw new Error("Workspace checkpoint is unavailable for enrollment")
  const authority = await runtime.currentAuthority()
  const checkpoint = (await readWorkspaceRevisionRecord(workspaceId))?.workspaceEngine
  if (!checkpoint) throw new Error("Workspace checkpoint is unavailable for enrollment")
  const configuration = JSON.parse(checkpoint.configuration) as { localAccessEpoch?: unknown }
  const accessEpoch = configuration.localAccessEpoch
  const role = profile.identity.personId === authority.currentOwner.personId ? "owner" : input.grant?.payload.role
  if (typeof accessEpoch !== "number" || !Number.isSafeInteger(accessEpoch) ||
      (role !== "owner" && role !== "editor" && role !== "visitor")) throw new Error("Workspace enrollment authority is unavailable")
  const attestation = await createSamePersonWorkspaceAttestation({ invite: input.invite, profile,
    recipientDeviceId: input.recipientDeviceId, recipientPublicKey: input.recipientPublicKey, authorityView,
    workspace: { id: workspaceId }, ownerPersonId: authority.currentOwner.personId,
    ownerPublicKey: authority.currentOwner.publicKey, accessEpoch, role })
  const plan = await planSamePersonReceipt(attestation, authorityView, input.grant, assertCurrent)
  await ensureIdentity()
  await runtime.recordSamePersonApproval(plan)
  await ensureIdentity()
}
