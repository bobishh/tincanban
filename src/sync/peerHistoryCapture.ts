import { canonicalizeJson } from "../domain/identity"
import { assertSigningContextCurrent, signWithContext, type VerifiedSigningContext } from "../domain/signingContext"
import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { readWorkspaceSigningAuthority } from "./changeAuthorization"
import { captureProfile, prepareWorkspaceHistorySource } from "./historyCheckpointSource"
import { archivePeerHistoryInWorker, isPeerHistoryTransitionActive } from "./peerHistoryArchiveClient"

const encoder = new TextEncoder()

export async function archiveWorkspaceHistoryLocally(input: { app: ReturnType<typeof useTincanban>; workspaceId: string;
  transitionId: string; previousBaselineId: string | null; guard: () => void }): Promise<void> {
  const { app, workspaceId, transitionId, previousBaselineId, guard } = input
  const profile = captureProfile(app)
  if (await defaultStorage.readWorkspaceBaselineId(workspaceId) !== previousBaselineId) {
    const active = await isPeerHistoryTransitionActive({ workspaceId, transitionId, previousBaselineId })
    guard()
    if (active) return
    throw new Error("Active history changed while this archive was pending")
  }

  const { source, signer, resolveSigningContext } = await prepareWorkspaceHistorySource(app, workspaceId, profile, transitionId, guard)
  const authority = await readWorkspaceSigningAuthority(workspaceId)
  const scope = authority.authority?.scopeAuthoritySnapshot
  guard()
  if (authority.invalid || !scope) throw new Error("Board is missing its signed authority record")
  let signingContext: VerifiedSigningContext | undefined
  await archivePeerHistoryInWorker({ source, signer, scope, transitionId, previousBaselineId }, {
    async sign(proposal) {
      guard()
      if (proposal.kind !== "workspace-history-baseline" || proposal.version !== 2 || proposal.workspaceId !== workspaceId ||
          proposal.personId !== signer.personId || proposal.deviceId !== signer.deviceId || proposal.transitionId !== transitionId) {
        throw new Error("Local history proposal differs from its verified transition")
      }
      signingContext = await resolveSigningContext({ workspaceId, transitionId, historyEpoch: proposal.historyEpoch })
      return encoder.encode(canonicalizeJson(await signWithContext(signingContext, proposal)))
    },
    async guard() {
      guard()
      if (!signingContext) throw new Error("Local history proposal has not been signed")
      await assertSigningContextCurrent(signingContext)
      guard()
    },
  })
  guard()
}
