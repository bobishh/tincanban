import { canonicalizeJson } from "./identityCrypto"
import { parseAutomationApproval } from "./automationApproval"
import { parseAutomationDefinition } from "./automationContract"
import { automationLifecycle } from "./automationLifecycle"
import { hasEntityKind, type WorkspaceDocumentV2, type WorkspaceEntity } from "./model"

export type ReplicaAutomationRoute = { origin: string; definitionId: string; executorPersonId: string; grantId: string }

export function readReplicaAutomationRoutes(doc: WorkspaceDocumentV2 | undefined, workspaceId: string): ReplicaAutomationRoute[] {
  if (!doc || doc.id !== workspaceId) throw new Error("Current workspace changed during Worker discovery")
  const routes: ReplicaAutomationRoute[] = []
  for (const entity of Object.values(doc.entities)) {
    if (!hasEntityKind(entity, "automation")) continue
    automationLifecycle(entity)
    routes.push(readTypedAutomationRoute(entity, workspaceId))
  }
  return routes
}

function readTypedAutomationRoute(entity: Extract<WorkspaceEntity, { kind: "automation" }>, workspaceId: string): ReplicaAutomationRoute {
  const definition = parseAutomationDefinition(JSON.parse(entity.definition))
  const approval = parseAutomationApproval(entity.approval)
  if (definition.scope.workspaceId !== workspaceId || definition.scope.workspaceId !== approval.grant.payload.workspaceId ||
      definition.scope.boardId !== approval.grant.payload.automation.boardId ||
      definition.scope.grantId !== approval.grant.payload.grantId || definition.id !== approval.definition.payload.id ||
      canonicalizeJson(definition) !== canonicalizeJson(approval.definition.payload) ||
      entity.executor.personId !== approval.grant.payload.personId || entity.placement.parentId !== definition.scope.boardId) {
    throw new Error("Automation definition, executor and signed approval do not agree")
  }
  return { origin: entity.executor.origin, definitionId: definition.id, executorPersonId: entity.executor.personId,
    grantId: approval.grant.payload.grantId }
}
