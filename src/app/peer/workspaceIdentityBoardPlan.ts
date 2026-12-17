import { free } from "@automerge/automerge/slim"
import type { LocalProfile } from "../../domain/identity"
import { addLocalBoardCandidate, type IdentityLocalBoardChoicePlan } from "../../domain/localBoardOwnership"
import { defaultStorage } from "../../storage"
import { workspaceRole } from "../../runtime/changeAuthorization"

export async function readIdentityBoardOwnership(profile: Pick<LocalProfile, "identity" | "device" | "certificate">,
  excludedIds: string[]): Promise<IdentityLocalBoardChoicePlan> {
  const plan: IdentityLocalBoardChoicePlan = { previousPersonId: profile.identity.personId, discardUntouchedDefaultIds: [], ownedBoards: [] }
  const excluded = new Set(excludedIds)
  const { available, archived } = await defaultStorage.listWorkspaceCatalog()
  for (const { id } of [...available, ...archived]) {
    const saved = await defaultStorage.loadWorkspaceDoc(id)
    if (!saved) throw new Error("A local board is unavailable; sign-in has not changed its ownership")
    try {
      if (!excluded.has(id)) addLocalBoardCandidate(plan, saved.doc, await workspaceRole(saved.doc, profile))
    } finally { free(saved.doc) }
  }
  return plan
}
