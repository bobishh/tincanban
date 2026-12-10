import { hasEntityKind, type WorkspaceDocumentV2 } from "./model"

export function workspaceChatRoomId(workspace: { ownerPersonId: string; boardId: string | null } | WorkspaceDocumentV2): string {
  const boardId = "boardId" in workspace ? workspace.boardId
    : Object.values(workspace.entities).find(entity => hasEntityKind(entity, "board"))?.id
  if (!boardId) throw new Error("Workspace has no board")
  return `${workspace.ownerPersonId}:${boardId}`
}
