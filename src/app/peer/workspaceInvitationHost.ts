import { createPairingSecret } from "@meta-uber/mesh-pairing"
import type { LocalProfile } from "../../domain/identity"
import { withWorkspaceMutation } from "../../workspaceMutation"
import { peerStore } from "./peerStore"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { createInvitationRoutes } from "./workspaceInvitationRoutes"
import { meshCatalog, ownerAuthorities } from "./workspaceCredentialCatalog"
import { uniqueCertificates } from "./workspaceConnectionState"
import type { SyncNode } from "./transport"
import type { DeviceCertificate } from "../../domain/model"
import { readIdentityWorkspaceRouteRecovery, restoreIdentityWorkspaceRoutes } from "../identity/identityWorkspaceRouteRecovery"
import { createOwnerReconnectPort } from "./ownerReconnectPort"

/** Prepare signed routes and checkpoint-fenced credential projections for an invitation. */
export async function prepareWorkspaceInvitationHost(workspaceIds: string[], node: Pick<SyncNode, "endpointId">, profile: LocalProfile,
  assertActive: () => void, resetWorkspaceId?: string) {
  let saved: ReturnType<typeof readIdentityWorkspaceRouteRecovery> | undefined
  const credentials = await Promise.all(workspaceIds.map(async id => {
    await assertPeerAuthorityCurrent(id)
    let credential = await peerStore.getWorkspaceCredential(id)
    if (!credential && id !== resetWorkspaceId) {
      const { envelopes } = await (saved ??= readIdentityWorkspaceRouteRecovery(profile.identity.personId))
      if (envelopes.some(envelope => envelope.workspaceId === id)) {
        const mesh = createOwnerReconnectPort({ getProfile: async () => profile, ensureNode: async () => node, assertActive })
        await restoreIdentityWorkspaceRoutes({ profile, mesh, envelopes, workspaceIds: [id],
          readCredential: workspace => peerStore.getWorkspaceCredential(workspace) })
        credential = await peerStore.getWorkspaceCredential(id)
        if (!credential) throw new Error("The saved workspace connection could not be restored")
      }
    }
    if (!credential) credential = await withWorkspaceMutation(id, async () => {
      await assertPeerAuthorityCurrent(id)
      const current = await peerStore.getWorkspaceCredential(id)
      if (current) return current
      const authority = await peerStore.getWorkspaceAuthority(id)
      if (!authority || authority.ownerPersonId !== profile.identity.personId || authority.ownerPublicKey !== profile.identity.publicKey || !authority.scopeAuthoritySnapshot) {
        throw new Error("Current signed workspace owner authority is unavailable")
      }
      const projection = { ...authority, transportSecret: createPairingSecret() }
      assertActive()
      await peerStore.putWorkspaceCredentialProjection(projection)
      return projection
    })
    if (!credential || credential.ownerPersonId !== profile.identity.personId || credential.ownerPublicKey !== profile.identity.publicKey || !credential.scopeAuthoritySnapshot) {
      throw new Error("Current signed workspace owner authority is unavailable")
    }
    assertActive()
    return credential
  }))
  const routes = await createInvitationRoutes(workspaceIds, node.endpointId, node.endpointId, profile)
  assertActive()
  const envelopes = credentials.map((credential, index) => ({ version: 1 as const, workspaceId: credential.workspaceId,
    ownerPersonId: credential.ownerPersonId, ownerPublicKey: credential.ownerPublicKey,
    ownerCertificates: uniqueCertificates(profile, [...routes[index]!.certificates, ...credential.ownerCertificates as DeviceCertificate[]]),
    transportSecret: credential.transportSecret, epoch: credential.epoch,
    peers: [routes[index]!], ownerHistory: ownerAuthorities(credential).slice(1), ...meshCatalog(credential),
    scopeAuthoritySnapshot: credential.scopeAuthoritySnapshot }))
  return { credentials, routes, envelopes }
}
