import type { WorkspaceAuthority, WorkspaceOwnershipTransfer, WorkspaceSuccessionClaim } from "@meta-uber/mesh-workspace"
import type { WorkspaceChangeAuthorization } from "./workspaceAuthorizationRecords"

export type WorkspaceWriteAuthorityEvidence = {
  genesisOwner: WorkspaceAuthority
  genesisEpoch: number
  currentOwner: WorkspaceAuthority
  currentEpoch: number
  ownershipTransfers: WorkspaceOwnershipTransfer[]
  successionClaims: WorkspaceSuccessionClaim[]
  revocations: unknown[]
  deviceRevocations: Array<{ record: unknown; signer: WorkspaceAuthority }>
  departures: Array<{ record: unknown; authority: WorkspaceAuthority }>
}

export type IncomingAuthorizationBundle =
  | { version: 1; records: unknown[]; authority: WorkspaceWriteAuthorityEvidence }
  | { version: 2; pages: unknown[][]; authority: WorkspaceWriteAuthorityEvidence }

type CausalAdmissionStatus =
  | { type: "admitted"; role: "owner" | "editor" | "visitor" | "automation" }
  | { type: "quarantined" | "pending"; reason: string }

export type AdmissionPlan = {
  decisions: Array<{ hash: string; status: CausalAdmissionStatus }>
  verifiedAuthorizations: WorkspaceChangeAuthorization[]
  authorizedDocument: number[] | Uint8Array
}
