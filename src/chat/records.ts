import { verifyEnvelope } from "../domain/identityCrypto"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import { peerStore } from "../app/peer/peerStore"
import type { WorkspaceAuthority } from "../app/peer/meshRecords"
import { canWorkspace } from "../domain/permissions"
import { parseAutomationGrantScope, parseAutomationMembershipScope,
  type AutomationMembershipGrant, type StandingAutomationWorkspaceGrant } from "../product-replica/automationGrant"
import { verifyChatRecordSignature, type ChatAuthority, type ChatPayload, type ChatRecord } from "./recordSignature"
export { verifyChatRecordSignature, type ChatAuthority, type ChatPayload, type ChatRecord } from "./recordSignature"

type ChatGrant = WorkspaceGrant | StandingAutomationWorkspaceGrant | AutomationMembershipGrant

async function grantSignedBy(grant: ChatGrant, authority: WorkspaceAuthority): Promise<boolean> {
  if (grant.signerKeyId === authority.personId) return verifyEnvelope<ChatGrant["payload"]>(grant, authority.publicKey)
  try {
    const { verifyDeviceChain } = await import("../app/peer/meshRecords")
    const certificates = authority.certificates.filter(cert => cert?.payload?.personId === authority.personId)
    const deviceKey = await verifyDeviceChain({ personId: authority.personId, publicKey: authority.publicKey,
      deviceId: grant.signerKeyId, certificates })
    return verifyEnvelope<ChatGrant["payload"]>(grant, deviceKey)
  } catch {
    return false
  }
}

function invalidRecord(message = "Invalid chat record"): never {
  throw new Error(message)
}

function workspaceOwners(
  storedAuthority: Awaited<ReturnType<typeof peerStore.getWorkspaceAuthority>>,
  ownerPersonId: string,
  recordAuthority: ChatAuthority,
): WorkspaceAuthority[] {
  if (!storedAuthority) return [{ personId: ownerPersonId, publicKey: recordAuthority.publicKey, certificates: recordAuthority.certificates }]
  return [{
    personId: storedAuthority.ownerPersonId,
    publicKey: storedAuthority.ownerPublicKey,
    certificates: storedAuthority.ownerCertificates as DeviceCertificate[],
  }, ...((storedAuthority.ownerHistory ?? []) as WorkspaceAuthority[])]
}

async function storedWorkspaceAuthority(grantWorkspaceId: string) {
  if (typeof indexedDB === "undefined") return null
  return await peerStore.getWorkspaceCredential(grantWorkspaceId) ?? peerStore.getWorkspaceAuthority(grantWorkspaceId)
}

function isCurrentOwner(
  payload: ChatPayload,
  signingOwner: WorkspaceAuthority,
  storedAuthority: Awaited<ReturnType<typeof storedWorkspaceAuthority>>,
  ownerPersonId: string,
  recordAuthority: ChatAuthority,
): boolean {
  const currentOwnerId = storedAuthority?.ownerPersonId ?? ownerPersonId
  return payload.personId === currentOwnerId && signingOwner.personId === currentOwnerId && !recordAuthority.grant
}

async function assertGrantPermission(
  record: ChatRecord,
  grantWorkspaceId: string,
  owners: WorkspaceAuthority[],
): Promise<void> {
  const { authority: recordAuthority, signed: { payload } } = record
  const grant = recordAuthority.grant
  const revoked = typeof indexedDB !== "undefined" &&
    (await peerStore.listPeers(grantWorkspaceId)).some(peer => peer.personId === payload.personId && peer.revokedAt)
  if (revoked) invalidRecord("Workspace access revoked")
  if (!grant && owners.slice(1).some(owner => owner.personId === payload.personId)) return
  if (!grant || grant.payload.kind !== "workspace-grant" || grant.payload.version !== 1) {
    invalidRecord("No permission to write to this chat")
  }
  if (grant.payload.personId !== payload.personId || grant.payload.workspaceId !== grantWorkspaceId) {
    invalidRecord("No permission to write to this chat")
  }
  const standing = assertChatGrantScope(grant, payload)
  for (const owner of owners) {
    const certificates = owner.publicKey === recordAuthority.publicKey
      ? [...new Map([...owner.certificates, ...recordAuthority.certificates].map(cert => [cert.signature, cert])).values()]
      : owner.certificates
    if (!await grantSignedBy(grant, { ...owner, certificates })) continue
    if (standing) {
      const { verifyAutomationChatAttestation } = await import("./automationAttestation")
      verifyAutomationChatAttestation(record, grant, { ...owner, certificates })
    }
    return
  }
  invalidRecord("Invalid workspace grant")
}

function assertChatGrantScope(grant: ChatGrant, payload: ChatPayload) {
  const scope = grant.payload.automation
  const standing = grant.payload.role === "automation" && scope && "service" in scope
  if (!standing && grant.payload.role === "automation") {
    try {
      if (scope && "membership" in scope) {
        parseAutomationMembershipScope(scope)
        if (payload.kind !== "chat-message" || !Number.isSafeInteger(grant.payload.accessEpoch) || grant.payload.accessEpoch! < 1) {
          throw new Error("Invalid automation chat membership")
        }
      } else parseAutomationGrantScope(scope, Date.parse(payload.createdAt))
    }
    catch { invalidRecord("Invalid automation chat grant") }
  }
  const capability = payload.kind === "chat-profile" ? "chat.profile" : "chat.write"
  if (!canWorkspace(grant.payload.role, capability)) invalidRecord("No permission to write to this chat")
  return standing
}

export async function verifyChatRecord(value: unknown, workspaceId: string, ownerPersonId: string, grantWorkspaceId = workspaceId): Promise<ChatRecord> {
  const record = await verifyChatRecordSignature(value, workspaceId)
  const payload = record.signed.payload
  const recordAuthority = record.authority
  if (!recordAuthority) throw new Error("Invalid workspace authority")
  const storedAuthority = await storedWorkspaceAuthority(grantWorkspaceId)
  const owners = workspaceOwners(storedAuthority, ownerPersonId, recordAuthority)
  const { keyId } = await import("../app/peer/meshRecords")
  const authorityPersonId = await keyId(recordAuthority.publicKey)
  const signingOwner = owners.find(owner => owner.personId === authorityPersonId && owner.publicKey === recordAuthority.publicKey)
  if (!signingOwner) throw new Error("Invalid workspace authority")
  const actsAsCurrentOwner = isCurrentOwner(payload, signingOwner, storedAuthority, ownerPersonId, recordAuthority)
  if (!actsAsCurrentOwner) await assertGrantPermission(record, grantWorkspaceId, owners)
  return record
}
