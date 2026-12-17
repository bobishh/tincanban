import { createPeerAdvertisement } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../../domain/identity"
import { defaultProofStore } from "../../domain/proofs"
import { uniqueCertificates } from "./workspaceConnectionState"
import { workspaceRecordSigning } from "./meshRecordSigning"
import type { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2, WorkspaceGrant, DeviceCertificate } from "../../domain/model"
import { peerStore } from "./peerStore"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"

export async function createInvitationRoutes(workspaceIds: string[], endpoint: string, instanceId: string, profile: LocalProfile, routeSequence?: number) {
  const certificates = uniqueCertificates(profile, await defaultProofStore.listCertificates())
  return Promise.all(workspaceIds.map(async workspaceId => createPeerAdvertisement(profile, workspaceId, endpoint, {
    certificates, instanceId, routeSequence, signing: await workspaceRecordSigning(profile, workspaceId, async () => "unjoined-route", ["peer-advertisement"]),
  })))
}

export async function refreshWorkspacePeerHandshake(runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>, workspaceId: string,
  endpoint: string, profile: LocalProfile, assertActive: () => void) {
  assertActive()
  await assertPeerAuthorityCurrent(workspaceId)
  const credential = await peerStore.getWorkspaceCredential(workspaceId)
  if (!credential) throw new Error("Workspace local membership is unavailable")
  const [route] = await createInvitationRoutes([workspaceId], endpoint, endpoint, profile)
  assertActive()
  await assertPeerAuthorityCurrent(workspaceId)
  if (JSON.stringify(await peerStore.getWorkspaceCredential(workspaceId)) !== JSON.stringify(credential)) throw new Error("Workspace local membership changed")
  runtime.updateLocalPeer({ ...route!, ...(credential.localGrant ? { grant: credential.localGrant as WorkspaceGrant,
    ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[] } : {}) })
}
