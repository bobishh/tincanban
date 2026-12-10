import { validateMessageContext, type MessageContext } from "./context"
import { verifyEnvelope, type SignedEnvelope } from "../domain/identityCrypto"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import type { AutomationMembershipGrant, StandingAutomationWorkspaceGrant } from "../product-replica/automationGrant"
import type { RustyAutomationOperationEvidence } from "@meta-uber/mesh-replication/rusty-automation-credentials"
import { validateDisplayName, normalizeDisplayName } from "./names"

type ChatGrant = WorkspaceGrant | StandingAutomationWorkspaceGrant | AutomationMembershipGrant

export type ChatPayload = {
  kind: "chat-message" | "chat-profile" | "chat-typing"
  version: 1 | 2
  context?: MessageContext
  workspaceId: string
  personId: string
  deviceId: string
  id: string
  createdAt: string
  text: string
  revision: number
}

export type ChatAuthority = {
  publicKey: string
  certificates: DeviceCertificate[]
  grant?: ChatGrant
}

export type ChatRecord = {
  signed: SignedEnvelope<ChatPayload>
  publicKey: string
  certificates: DeviceCertificate[]
  authority: ChatAuthority
  automationOperation?: RustyAutomationOperationEvidence
}

function invalidRecord(message = "Invalid chat record"): never {
  throw new Error(message)
}

function validatePayloadIdentity(record: ChatRecord, payload: ChatPayload, workspaceId: string): void {
  if (!["chat-message", "chat-profile", "chat-typing"].includes(payload.kind)) return invalidRecord()
  if (payload.workspaceId !== workspaceId) return invalidRecord()
  if (typeof payload.personId !== "string" || typeof payload.deviceId !== "string") return invalidRecord()
  if (typeof payload.id !== "string" || !payload.id.startsWith(`${payload.deviceId}:`) || payload.id.length > 160) return invalidRecord()
  if (typeof payload.text !== "string" || typeof payload.createdAt !== "string") return invalidRecord()
  if (record.signed.signerKeyId !== payload.deviceId) return invalidRecord()
}

function validatePayloadTimestamp(payload: ChatPayload): void {
  if (!Number.isFinite(Date.parse(payload.createdAt))) return invalidRecord()
  if (new Date(payload.createdAt).toISOString() !== payload.createdAt) return invalidRecord()
  if (Date.parse(payload.createdAt) > Date.now() + 300_000) return invalidRecord()
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0) return invalidRecord()
}

function validateRecordShape(record: ChatRecord, workspaceId: string): ChatPayload {
  const payload = record?.signed?.payload
  if (!payload || ![1, 2].includes(payload.version)) return invalidRecord()
  if (payload.version === 1 && payload.context !== undefined) return invalidRecord()
  if (payload.version === 2) {
    if (payload.kind !== "chat-message") return invalidRecord()
    validateMessageContext(payload.context, workspaceId, payload.id)
  }
  validatePayloadIdentity(record, payload, workspaceId)
  validatePayloadTimestamp(payload)
  return payload
}

function validatePayloadText(payload: ChatPayload): void {
  if (payload.kind === "chat-profile") {
    if (validateDisplayName(payload.text) || normalizeDisplayName(payload.text) !== payload.text) {
      invalidRecord("Invalid display name")
    }
    return
  }
  if (payload.kind === "chat-typing") {
    if (!["typing", "idle"].includes(payload.text)) invalidRecord("Invalid typing presence")
    return
  }
  if (!payload.text.trim() || [...payload.text].length > 8000) {
    invalidRecord("Message must contain 1–8,000 characters")
  }
}

function detachedChatRecord(value: unknown): ChatRecord {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return invalidRecord()
  }
  if (typeof serialized !== "string") return invalidRecord()
  if (new TextEncoder().encode(serialized).byteLength > 32768) throw new Error("Chat record too large")
  try {
    return JSON.parse(serialized) as ChatRecord
  } catch {
    return invalidRecord()
  }
}

export async function verifyChatRecordSignature(value: unknown, workspaceId: string): Promise<ChatRecord> {
  const record = detachedChatRecord(value)
  const payload = validateRecordShape(record, workspaceId)
  validatePayloadText(payload)
  const { verifyDeviceChain } = await import("@meta-uber/mesh-workspace")
  const key = await verifyDeviceChain({
    personId: payload.personId,
    publicKey: record.publicKey,
    deviceId: payload.deviceId,
    certificates: record.certificates,
  })
  if (!await verifyEnvelope(record.signed, key)) throw new Error("Invalid message signature")
  return record
}
