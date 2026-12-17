import type { LocalProfile } from "../domain/identity"
import type { IdentityLocalBoardChoicePlan } from "../domain/localBoardOwnership"
import { readPendingLocalWorkspaceOwnershipIntent } from "./peer/localWorkspaceOwnership"

export { isEmptyDefaultBoard } from "../domain/localBoardOwnership"

export type IdentityLocalBoardChoice =
  | { kind: "stay" }
  | { kind: "add"; workspaceIds: string[] }

/** Classify durable owned content before changing the active Identity. */
export async function readIdentityLocalBoardPlan(profile: LocalProfile, targetPersonId?: string): Promise<IdentityLocalBoardChoicePlan> {
  const excludedIds = targetPersonId ? await readPendingLocalWorkspaceOwnershipIntent(profile, targetPersonId) : []
  const { identity, device, certificate } = profile
  const access = { identity, device, certificate }
  if (typeof window === "undefined") {
    const { readIdentityBoardOwnership } = await import("./peer/workspaceIdentityBoardPlan")
    return readIdentityBoardOwnership(access, excludedIds)
  }
  const { readIdentityBoardPlanInWorker } = await import("../runtime/workspaceDocumentWorkerClient")
  return readIdentityBoardPlanInWorker(access, excludedIds)
}

/** Resolve explicit UI choice to the selected local-owner set; transfer logic stays with mesh authority. */
export function selectedIdentityLocalBoardIds(
  plan: IdentityLocalBoardChoicePlan,
  choice: IdentityLocalBoardChoice,
): string[] {
  if (choice.kind === "stay") return []
  const allowed = new Set(plan.ownedBoards.map(board => board.workspaceId))
  const selected = new Set(choice.workspaceIds)
  if (selected.size !== choice.workspaceIds.length || [...selected].some(id => !allowed.has(id))) {
    throw new Error("Selected board is not in the local ownership choice")
  }
  return plan.ownedBoards.filter(board => selected.has(board.workspaceId)).map(board => board.workspaceId)
}
