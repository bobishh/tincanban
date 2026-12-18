import type { useTincanban } from "../state"
import { automationBoardDescription } from "./automation"
import { inspectKnownAutomation } from "./automationInstanceManagement"
import { isLegacyAutomationGrant, parseAutomationApproval } from "../domain/automationApproval"
import { automationEntityId, automationLifecycle } from "../domain/automationLifecycle"
import { hasEntityKind } from "../domain/model"
import { workspaceRole } from "../runtime/changeAuthorization"
import type { AutomationInstanceReadInput, AutomationInstanceRelay } from "./automationInstanceClient"

type Workspace = ReturnType<typeof useTincanban>

export async function readServiceUpgradeBoard(workspace: Workspace, target: AutomationInstanceReadInput) {
  const current = workspace.getCurrentProfile()
  if (!current) throw new Error("Sign in on the authorized owner device")
  const profile = structuredClone(current)
  await workspace.whenReady()
  await workspace.switchWorkspace(target.workspaceId)
  const doc = await workspace.readWorkspaceDoc(target.workspaceId)
  if (doc.id !== target.workspaceId || doc.archivedAt || await workspaceRole(doc, profile) !== "owner") {
    throw new Error("Open the existing board on the authorized owner device")
  }
  const entity = doc.entities[automationEntityId(target.definitionId)]
  if (!hasEntityKind(entity, "automation") || entity.executor.personId !== target.executorPersonId ||
      entity.executor.origin !== target.origin || automationLifecycle(entity).state === "deleted") {
    throw new Error("Sync the existing board to review this automation’s access")
  }
  const { definition, grant } = parseAutomationApproval(entity.approval)
  const { id, scope, name, type, typeVersion, parameters } = definition.payload
  if (id !== target.definitionId || scope.workspaceId !== target.workspaceId ||
      scope.boardId !== entity.placement.parentId || scope.boardId !== grant.payload.automation.boardId ||
      grant.payload.personId !== target.executorPersonId) {
    throw new Error("The board approval does not match this workflow’s current automation")
  }
  const configuration = { name, type, typeVersion, parameters }
  const { columns } = grant.payload.automation
  const inboxColumnId = "inbox" in columns ? columns.inbox : undefined
  return { profile, grant, configuration, boardId: scope.boardId, inboxColumnId, board: automationBoardDescription(doc, configuration, inboxColumnId) }
}

export async function prepareServiceAccessUpgrade(workspace: Workspace, target: AutomationInstanceReadInput,
  relay: AutomationInstanceRelay, expectedFingerprint: string, ensureCurrent: () => void) {
  const { profile, grant, configuration, boardId, board, inboxColumnId } = await readServiceUpgradeBoard(workspace, target)
  if (board.fingerprint !== expectedFingerprint) throw new Error("Review the changed board permissions")
  const check = () => {
    ensureCurrent()
    if (workspace.getActiveDoc()?.id !== target.workspaceId) throw new Error("Board changed during service approval")
  }
  const { description, identity } = await inspectKnownAutomation(profile, { ...target, approvalBoardId: boardId }, { relay, ensureCurrent: check })
  const matchingGrant = description.grantId === grant.payload.grantId ||
    description.expiresAt !== null && !isLegacyAutomationGrant(grant)
  if (!matchingGrant || description.adoptionRequired || description.state === "deleted" ||
      description.serviceAccessVersion !== 1) {
    throw new Error("The existing executor could not confirm support for service access on this board")
  }
  const { exportAutomationConnectionPacket } = await import("./automationActivation")
  check()
  const packet = await exportAutomationConnectionPacket(workspace, identity, target.workspaceId, board.fingerprint,
    configuration, { grant, storage: description.storage }, inboxColumnId)
  check()
  return { packet, identity }
}
