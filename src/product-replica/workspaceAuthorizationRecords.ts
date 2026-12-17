import type { WorkspaceMemberGrant } from "@meta-uber/mesh-workspace"
import { type SignedEnvelope } from "../domain/identityCrypto"
import type { DeviceCertificate } from "../domain/model"
import type { RustyAutomationOperationEvidence } from "@meta-uber/mesh-replication/rusty-automation-credentials"

export type WorkspaceChangeAuthorization = {
  signed: SignedEnvelope<{ kind: "workspace-changes"; version: 1; workspaceId: string; hashes: string[]; personId: string; deviceId: string }>
  publicKey: string
  certificates: DeviceCertificate[]
  grant?: WorkspaceMemberGrant
  automationOperation?: RustyAutomationOperationEvidence
  ownerPublicKey: string
  ownerCertificates: DeviceCertificate[]
}
