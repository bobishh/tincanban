export function workspaceChatRoomId(workspace: { ownerPersonId: string; boardId: string | null }): string {
  if (!workspace.boardId) throw new Error("Workspace has no board")
  return `${workspace.ownerPersonId}:${workspace.boardId}`
}
