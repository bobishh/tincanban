import { z } from "zod"
import type { LocalProfile } from "@meta-uber/mesh-identity"
import type { AutomationWorkspaceGrantIntent, ScopedAutomationGrant, WorkspaceRecordSigner } from "@meta-uber/mesh-workspace"

export type AutomationGrantScope = {
  version: 1 | 2
  boardId: string
  columns: { lead: string; applied?: string; interview: string; rejected: string; inbox?: never }
  fieldIds: string[]
  expiresAt: number
}
type AutomationBoardScope = Omit<AutomationGrantScope, "expiresAt">
export type StandingAutomationGrantScope = AutomationBoardScope & {
  service: {
    version: 1
    definitionId: string
    issuerKeyId: string
  }
}
const definitionId = /^[A-Za-z0-9_-]{1,128}$/u
const identifier = z.string().max(256).refine(id => Boolean(id.trim()))
export const privateTaskMembershipSchema = z.strictObject({
  version: z.literal(1), boardId: identifier, columns: z.strictObject({ inbox: identifier }), fieldIds: z.tuple([]),
  membership: z.strictObject({ version: z.literal(1), definitionId: z.string().regex(definitionId) }),
})
type PrivateTaskScope = z.infer<typeof privateTaskMembershipSchema> & {
  columns: { lead?: never; applied?: never; interview?: never; rejected?: never }
}
export type AutomationMembershipScope = PrivateTaskScope | (AutomationBoardScope & {
  membership: { version: 1; definitionId: string }
})

export function isPrivateTaskScope(scope: AutomationBoardScope | PrivateTaskScope): scope is PrivateTaskScope {
  return scope?.columns?.inbox !== undefined
}
export type StandingAutomationWorkspaceGrant = ScopedAutomationGrant<StandingAutomationGrantScope>
export type AutomationMembershipGrant = ScopedAutomationGrant<AutomationMembershipScope>

const boardScopeFields = ["version", "boardId", "columns", "fieldIds"]

/** Validate Tincanban's board and workflow scope before issuing a grant. */
export function parseAutomationGrantScope(value: unknown, now = Date.now()): AutomationGrantScope {
  const scope = structuredClone(value) as AutomationGrantScope
  if (!exactKeys(scope, [...boardScopeFields, "expiresAt"]) || !validBoardScope(scope) ||
      !Number.isSafeInteger(scope.expiresAt) || scope.expiresAt <= now) {
    throw new TypeError("Invalid automation grant scope")
  }
  return scope
}

/** Parse standing approval evidence. A current credential is required to exercise the scope. */
export function parseStandingAutomationGrantScope(value: unknown): StandingAutomationGrantScope {
  const scope = structuredClone(value) as StandingAutomationGrantScope
  if (!exactKeys(scope, [...boardScopeFields, "service"]) || !validBoardScope(scope) ||
      !exactKeys(scope.service, ["version", "definitionId", "issuerKeyId"]) || scope.service.version !== 1 ||
      typeof scope.service.definitionId !== "string" || !definitionId.test(scope.service.definitionId) ||
      typeof scope.service.issuerKeyId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(scope.service.issuerKeyId)) {
    throw new TypeError("Invalid standing automation grant scope")
  }
  return scope
}

export function parseAutomationMembershipScope(value: unknown): AutomationMembershipScope {
  if (isPrivateTaskScope(value as AutomationMembershipScope)) return privateTaskMembershipSchema.parse(value)
  const scope = structuredClone(value) as Exclude<AutomationMembershipScope, PrivateTaskScope>
  if (!exactKeys(scope, [...boardScopeFields, "membership"]) || !validBoardScope(scope) ||
      !exactKeys(scope.membership, ["version", "definitionId"]) || scope.membership.version !== 1 ||
      typeof scope.membership.definitionId !== "string" || !definitionId.test(scope.membership.definitionId)) {
    throw new TypeError("Invalid automation membership scope")
  }
  return scope
}

function validBoardScope(scope: AutomationBoardScope): boolean {
  return [1, 2].includes(scope.version) && typeof scope.boardId === "string" && Boolean(scope.boardId.trim()) &&
    validJobColumns(scope.columns) && uniqueIds(scope.fieldIds, 128)
}

/** Issue one exact scoped grant, with optional application-owned live signing authorization. */
export async function createAutomationWorkspaceGrant(profile: LocalProfile, intent: AutomationWorkspaceGrantIntent<AutomationGrantScope>,
  signer?: WorkspaceRecordSigner): Promise<ScopedAutomationGrant<AutomationGrantScope>> {
  const { signScopedAutomationGrant } = await import("@meta-uber/mesh-workspace")
  return signScopedAutomationGrant(profile, { ...intent, scope: parseAutomationGrantScope(intent.scope) }, signer)
}

/** Sign standing service approval. Protected use requires a separate, current issuer credential. */
export async function createStandingAutomationWorkspaceGrant(profile: LocalProfile,
  intent: AutomationWorkspaceGrantIntent<StandingAutomationGrantScope>,
  signer?: WorkspaceRecordSigner): Promise<StandingAutomationWorkspaceGrant> {
  const { signScopedAutomationGrant } = await import("@meta-uber/mesh-workspace")
  return signScopedAutomationGrant(profile, { ...intent, scope: parseStandingAutomationGrantScope(intent.scope) }, signer)
}

export async function createAutomationMembershipGrant(profile: LocalProfile,
  intent: AutomationWorkspaceGrantIntent<AutomationMembershipScope>,
  signer?: WorkspaceRecordSigner): Promise<AutomationMembershipGrant> {
  const { signScopedAutomationGrant } = await import("@meta-uber/mesh-workspace")
  return signScopedAutomationGrant(profile, { ...intent, scope: parseAutomationMembershipScope(intent.scope) }, signer)
}

function exactKeys(value: unknown, fields: string[]): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)))
}

function uniqueIds(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(id => typeof id === "string" && Boolean(id)) &&
    new Set(value).size === value.length
}

export function validJobColumns(value: Partial<AutomationGrantScope["columns"]>): value is AutomationGrantScope["columns"] {
  if (!exactKeys(value, ["lead", "interview", "rejected", ...(value?.applied === undefined ? [] : ["applied"])])) return false
  return uniqueIds([value.lead, value.interview, value.rejected, ...(value.applied === undefined ? [] : [value.applied])], 4)
}
