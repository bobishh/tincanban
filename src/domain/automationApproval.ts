import { z } from "zod"
import { privateTaskMembershipSchema, type AutomationMembershipScope } from "../product-replica/automationGrant"
import { assertAutomationScopeType, parseAutomationDefinition } from "./automationContract"

const identifier = z.string().min(1).max(256)
const signature = { signerKeyId: identifier, signature: z.string().min(1).max(128) }
const grantFields = {
  kind: z.literal("workspace-grant"), version: z.literal(1), grantId: identifier, workspaceId: identifier,
  personId: identifier, role: z.literal("automation"), accessEpoch: z.number().int().positive(),
}
const scopeFields = {
  version: z.union([z.literal(1), z.literal(2)]), boardId: identifier,
  columns: z.strictObject({ lead: identifier, applied: identifier.optional(), interview: identifier, rejected: identifier }),
  fieldIds: z.array(identifier).min(1).max(128),
}
const membership = z.strictObject({ version: z.literal(1), definitionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) })
const service = membership.extend({ issuerKeyId: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) })
const grantSchema = z.strictObject({ ...signature, payload: z.strictObject({ ...grantFields,
  automation: z.union([
    z.strictObject({ ...scopeFields, expiresAt: z.number().int().positive() }),
    z.strictObject({ ...scopeFields, service }),
    z.strictObject({ ...scopeFields, membership }),
    privateTaskMembershipSchema,
  ]),
}) })
const approvalSchema = z.strictObject({
  definition: z.strictObject({ ...signature, payload: z.unknown().transform(parseAutomationDefinition) }),
  grant: grantSchema,
})

type GrantMetadata = z.infer<typeof grantSchema>
type Scope = GrantMetadata["payload"]["automation"]
type ScopedGrant<T> = Omit<GrantMetadata, "payload"> & { payload: Omit<GrantMetadata["payload"], "automation"> & { automation: T } }
export type LegacyAutomationGrant = ScopedGrant<Extract<Scope, { expiresAt: number }>>
type ServiceAutomationGrant = ScopedGrant<Extract<Scope, { service: unknown }>>
type MembershipAutomationGrant = ScopedGrant<AutomationMembershipScope>
type Approval = { definition: z.infer<typeof approvalSchema>["definition"]; grant: LegacyAutomationGrant | ServiceAutomationGrant | MembershipAutomationGrant }

export function isLegacyAutomationGrant(grant: Approval["grant"]): grant is LegacyAutomationGrant {
  return "expiresAt" in grant.payload.automation
}

export function isServiceAutomationGrant(grant: Approval["grant"]): grant is ServiceAutomationGrant {
  return "service" in grant.payload.automation
}

/** Public signed metadata only. Cryptographic admission remains mandatory before Worker execution. */
export function parseAutomationApproval(data: string): Approval {
  if (data.length > 32768) throw new Error("Automation approval exceeds the size limit")
  const result = approvalSchema.parse(JSON.parse(data))
  const scope = result.definition.payload.scope
  const grant = result.grant.payload
  const binding = "service" in grant.automation ? grant.automation.service
    : "membership" in grant.automation ? grant.automation.membership : undefined
  if (binding && binding.definitionId !== result.definition.payload.id) {
    throw new Error("Standing approval does not match the automation definition")
  }
  assertAutomationScopeType(result.definition.payload, grant.automation)
  if (scope.workspaceId !== grant.workspaceId || scope.boardId !== grant.automation.boardId || scope.grantId !== grant.grantId ||
    result.definition.signerKeyId !== result.grant.signerKeyId) throw new Error("Automation approval does not match its signed type scope")
  return result as Approval
}

export function isAutomationApprovalData(data: string): boolean {
  try { parseAutomationApproval(data); return true } catch { return false }
}
