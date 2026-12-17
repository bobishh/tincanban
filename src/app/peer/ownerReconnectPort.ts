import type { LocalProfile } from "../../domain/identity"
import { isCurrentIdentityProfile } from "../../domain/identity"
import type { DeviceCertificate, WorkspaceGrant } from "../../domain/model"
import { captureWorkspaceRouteEnvelopes } from "../identity/identityWorkspaceRouteRecovery"
import { peerStore } from "./peerStore"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import { createInvitationRoutes } from "./workspaceInvitationRoutes"
import { prepareWorkspaceInvitation } from "./workspaceInvitationInstall"
import { createInvitationCommitPort } from "../../runtime/workspaceInvitation"
import type { MeshWorkspaceEnvelope } from "./workspaceConnectionState"
import type { SyncNode } from "./transport"

/** Owner recovery consumes the same verified invitation plan and checkpoint as normal joining. */
export function createOwnerReconnectPort(input: { getProfile(): Promise<LocalProfile>; ensureNode(): Promise<Pick<SyncNode, "endpointId">>; assertActive(): void }) {
  const guard = (profile: LocalProfile) => {
    input.assertActive()
    if (!isCurrentIdentityProfile(profile)) throw new Error("Owner reconnect Identity changed")
  }
  return {
    async invitationPayload(workspaceIds: string[], grants: WorkspaceGrant[] = [], workspaceEndpoint?: string) {
      if (!workspaceIds.length) return []
      const profile = await input.getProfile()
      guard(profile)
      for (const id of workspaceIds) await assertPeerAuthorityCurrent(id)
      const node = await input.ensureNode()
      guard(profile)
      const live = workspaceEndpoint ?? node.endpointId
      const [envelopes, routes, pairing] = await Promise.all([
        captureWorkspaceRouteEnvelopes(peerStore, workspaceIds, profile),
        // Prefer the active node over temporary pairing endpoints after the ceremony.
        createInvitationRoutes(workspaceIds, live, live, profile, Date.now()),
        live === node.endpointId ? [] : createInvitationRoutes(workspaceIds, node.endpointId, node.endpointId, profile),
      ])
      guard(profile)
      for (const id of workspaceIds) await assertPeerAuthorityCurrent(id)
      guard(profile)
      return envelopes.map(envelope => {
        const signed = [...routes, ...pairing].filter(value => value.advertisement.payload.workspaceId === envelope.workspaceId)
        const grant = grants.find(value => value.payload.workspaceId === envelope.workspaceId)
        if (!signed.length || (!grant && envelope.ownerPersonId !== profile.identity.personId)) {
          throw new Error("Current workspace route or grant is unavailable")
        }
        const local = grant ? signed.map(route => ({ ...route, grant, ownerPublicKey: envelope.ownerPublicKey,
          ownerCertificates: envelope.ownerCertificates as DeviceCertificate[] })) : signed
        return { ...envelope, peers: [...envelope.peers.filter(value =>
          value.advertisement.payload.deviceId !== profile.device.deviceId), ...local] }
      })
    },
    async createGuestAdvertisements(workspaceIds: string[], endpoint: string, profile: LocalProfile) {
      guard(profile)
      const advertisements = await createInvitationRoutes(workspaceIds, endpoint, endpoint, profile)
      guard(profile)
      return advertisements
    },
    async prepareInvitation(envelopes: MeshWorkspaceEnvelope[], workspaceIds: string[], profile: LocalProfile, grants: WorkspaceGrant[]) {
      guard(profile)
      const node = await input.ensureNode()
      guard(profile)
      const advertisements = await createInvitationRoutes(workspaceIds, node.endpointId, node.endpointId, profile)
      // The sender's checkpoint can predate enrollment. Keep its signer first for SDK verification
      // and admit the local owner's signing chain with the receiving checkpoint.
      envelopes = envelopes.map(envelope => {
        if (envelope.ownerPersonId !== profile.identity.personId || envelope.ownerPublicKey !== profile.identity.publicKey ||
            !envelope.ownerCertificates.length) return envelope
        const local = advertisements.find(route => route.advertisement.payload.workspaceId === envelope.workspaceId)
        if (!local) throw new Error("Local owner route is unavailable")
        const known = new Set((envelope.ownerCertificates as DeviceCertificate[]).map(cert => cert.signature))
        return { ...envelope, ownerCertificates: [...envelope.ownerCertificates, ...local.certificates.filter(cert => !known.has(cert.signature))] }
      })
      const assertActive = () => guard(profile)
      const port = createInvitationCommitPort({ profile, envelopes, advertisements, assertActive })
      return prepareWorkspaceInvitation({ envelopes, workspaceIds, grants, profile, port, now: Date.now(), assertActive })
    },
  }
}
export type OwnerReconnectPort = ReturnType<typeof createOwnerReconnectPort>
