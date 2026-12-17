import type { LocalProfile } from "../../domain/identity"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import type { defaultProofStore } from "../../domain/proofs"
import {
  type WorkspaceDeparture, type WorkspaceDeviceRevocation, type WorkspaceAuthority, type WorkspaceMemberBundle, type WorkspaceOwnershipTransfer, type WorkspaceRevocation,
  type WorkspaceSuccessionPolicy, type WorkspaceSuccessionVote, type WorkspaceSuccessionClaim } from "./meshRecords"
import { type WorkspaceMeshCredential, type WorkspacePeerRecord } from "./peerStore"
import { revocations } from "./workspaceCredentialCatalog"
export { deviceRevocations, meshCatalog, ownerAuthorities, ownershipTransfers, revocations,
  successionClaims, successionPolicy, successionVotes } from "./workspaceCredentialCatalog"
type ScopeSuccessionTransfer = {
  fromControlEpoch: number
  claim: WorkspaceSuccessionClaim
  revocations: WorkspaceRevocation[]
}

export type ScopeAuthoritySnapshot = {
  genesis: unknown
  grants: unknown[]
  grantIssuers: unknown[]
  revocations: unknown[]
  controlTransfers: unknown[]
  successionTransfers?: ScopeSuccessionTransfer[]
}

export type MeshWorkspaceEnvelope = {
  version: 1
  workspaceId: string
  ownerPersonId: string
  ownerPublicKey: string
  ownerCertificates: unknown[]
  transportSecret: string
  epoch: number
  peers: WorkspaceMemberBundle[]
  departures?: WorkspaceDeparture[]
  deviceRevocations?: WorkspaceDeviceRevocation[]
  revocations?: WorkspaceRevocation[]
  ownerHistory?: WorkspaceAuthority[]
  ownershipTransfers?: WorkspaceOwnershipTransfer[]
  successionPolicy?: WorkspaceSuccessionPolicy
  successionVotes?: WorkspaceSuccessionVote[]
  successionClaims?: WorkspaceSuccessionClaim[]
  scopeAuthoritySnapshot?: ScopeAuthoritySnapshot
}

export type MeshExport = {
  version: 1
  peers: WorkspaceMemberBundle[]
  departures?: WorkspaceDeparture[]
  deviceRevocations?: WorkspaceDeviceRevocation[]
  revocations: WorkspaceRevocation[]
  ownershipTransfers?: WorkspaceOwnershipTransfer[]
  successionPolicy?: WorkspaceSuccessionPolicy
  successionVotes?: WorkspaceSuccessionVote[]
  successionClaims?: WorkspaceSuccessionClaim[]
  scopeAuthoritySnapshot?: ScopeAuthoritySnapshot
}

export type MeshPeerView = {
  workspaceId: string
  personId: string
  deviceId: string
  role: WorkspacePeerRecord["role"]
  endpoint: string
  online: boolean
  lastSeen: string
  revokedAt?: string | null
  deviceName?: string
  userAgent?: string
}

export type MeshSuccessionView = {
  workspaceId: string
  successorPersonId: string | null
  eligibleEditorPersonIds: string[]
  votes: Array<{ voterPersonId: string; candidatePersonId: string }>
  quorum: number
  conflicted: boolean
}

export function uniqueCertificates(profile: LocalProfile, certificates: Awaited<ReturnType<typeof defaultProofStore.listCertificates>>) {
  const all = [profile.certificate, ...certificates]
    .filter(cert => cert?.payload?.personId === profile.identity.personId)
  const seen = new Set<string>()
  return all.filter(cert => {
    const key = `${cert.payload.deviceId}:${cert.signature}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function revokedPersonIds(credential: WorkspaceMeshCredential) {
  return new Set(revocations(credential).map(record => record.payload.personId))
}

/** A signed grant issued after a removal has a new access generation. Legacy
 * grants are generation 1, so old persisted documents still verify normally. */
export function isGrantRevoked(credential: Pick<WorkspaceMeshCredential, "ownerPersonId" | "catalog">, personId: string,
  grant: { payload?: { accessEpoch?: unknown } } | undefined): boolean {
  return meshRustRuntime().state.isGrantRevoked(credential, personId, grant ?? null)
}

export function isDeviceRevoked(credential: Pick<WorkspaceMeshCredential, "catalog">, personId: string, deviceId: string): boolean {
  return meshRustRuntime().state.isDeviceRevoked(credential, personId, deviceId)
}
