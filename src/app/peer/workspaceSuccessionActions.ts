import type { BrowserWorkspaceRuntime, WorkspaceRecordSigner } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../../domain/identity"
import type { WorkspaceDocumentV2, WorkspaceGrant } from "../../domain/model"
import { withWorkspaceMutation } from "../../workspaceMutation"
import { defaultStorage } from "../../storage"
import { readWorkspaceRevisionRecord } from "../../storageJournal"
import { assertPeerAuthorityCurrent, inspectAdmittedWorkspace } from "./workspacePeerAuthorityFence"
import { workspaceRecordSigning } from "./meshRecordSigning"
import { peerStore } from "./peerStore"

/** Signed succession evidence is checked and retained by the workspace runtime. */
export function workspaceSuccessionActions(runtimes: ReadonlyMap<string, BrowserWorkspaceRuntime<WorkspaceDocumentV2>>,
  profile: LocalProfile, assertActive: () => void,
  refreshHandshake?: (workspaceId: string, runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>) => Promise<void>) {
  const runtimeFor = (workspaceId: string) => {
    const runtime = runtimes.get(workspaceId)
    if (!runtime) throw new Error("Workspace succession runtime is unavailable")
    return runtime
  }
  const signAtCheckpoint = <T>(workspaceId: string, purposes: string[],
    sign: (snapshot: BrowserWorkspaceRuntime<WorkspaceDocumentV2>, signer: WorkspaceRecordSigner) => Promise<T>) =>
    withWorkspaceMutation(workspaceId, async () => {
      assertActive()
      await assertPeerAuthorityCurrent(workspaceId)
      const current = await readWorkspaceRevisionRecord(workspaceId)
      if (!current) throw new Error("Workspace succession authority changed")
      const snapshot = inspectAdmittedWorkspace(workspaceId, current)
      const signer = await workspaceRecordSigning(profile, workspaceId, async () => {
        assertActive()
        if (await defaultStorage.readWorkspaceRevision(workspaceId) !== current.revision) throw new Error("Workspace succession authority changed")
        return current.revision
      }, purposes)
      return sign(snapshot, signer)
    })
  return {
    async setSuccessor(workspaceId: string, personId: string | null) {
      const runtime = runtimeFor(workspaceId)
      const policy = await signAtCheckpoint(workspaceId, ["workspace-succession-policy"], async (snapshot, signer) => {
        const authority = await snapshot.currentAuthority()
        if (authority.currentOwner.personId !== profile.identity.personId) throw new Error("Only the current workspace owner can set succession")
        const editors = [...new Set((await snapshot.invitationMembers()).filter(member => member.grant.payload.role === "editor")
          .map(member => member.person))].sort()
        if (personId !== null && !editors.includes(personId)) throw new Error("Workspace successor must be an admitted editor")
        const { createWorkspaceSuccessionPolicy } = await import("@meta-uber/mesh-workspace")
        return createWorkspaceSuccessionPolicy(profile, workspaceId, personId, editors, authority.currentEpoch,
          new Date().toISOString(), signer)
      })
      await runtime.recordSuccessionPolicy(policy)
      await runtime.dispatch({ type: "tickPeers" }, { project: false })
    },
    async voteForSuccessor(workspaceId: string, personId: string) {
      const runtime = runtimeFor(workspaceId)
      const vote = await signAtCheckpoint(workspaceId, ["workspace-succession-vote"], async (snapshot, signer) => {
        const { policy } = await snapshot.succession()
        const credential = await peerStore.getWorkspaceCredential(workspaceId)
        const grant = credential?.localGrant as WorkspaceGrant | undefined
        if (!policy || !grant) throw new Error("Workspace succession membership is unavailable")
        const { createWorkspaceSuccessionVote } = await import("@meta-uber/mesh-workspace")
        return createWorkspaceSuccessionVote(profile, policy, personId, grant, new Date().toISOString(), [profile.certificate],
          signer)
      })
      await runtime.recordSuccessionVote(vote)
      await runtime.dispatch({ type: "tickPeers" }, { project: false })
    },
    async claimSuccession(workspaceId: string) {
      const runtime = runtimeFor(workspaceId)
      if (!refreshHandshake) throw new Error("Workspace succession handshake is unavailable")
      const guard = async () => { assertActive(); await assertPeerAuthorityCurrent(workspaceId) }
      await guard()
      let proposal = await runtime.successionProposal()
      if (!proposal) {
        proposal = await signAtCheckpoint(workspaceId, ["workspace-succession-claim", "workspace-grant"], async (snapshot, signer) => {
          const [authority, succession, credential, admission] = await Promise.all([snapshot.currentAuthority(), snapshot.succession(),
            peerStore.getWorkspaceCredential(workspaceId), import("../../storageJournal").then(module => module.readWorkspaceAdmission(workspaceId))])
          const grant = credential?.localGrant as WorkspaceGrant | undefined
          if (!credential || !grant || !succession.policy || !admission?.heads.length) throw new Error("Workspace succession evidence is unavailable")
          const { createWorkspaceSuccessionClaim } = await import("@meta-uber/mesh-workspace")
          const claim = await createWorkspaceSuccessionClaim(profile, succession.policy, succession.votes, grant, admission.heads,
            authority.currentEpoch + 1, [profile.certificate], new Date().toISOString(),
            signer)
          const currentScope = credential.scopeAuthoritySnapshot
          let scope: unknown = currentScope
          if (currentScope) {
            const { meshRustRuntime } = await import("@meta-uber/mesh-replication/runtime")
            const current = meshRustRuntime().state.validateScopeAuthority(currentScope, Date.now()) as { controlEpoch: number }
            const transfers: unknown[] = "successionTransfers" in currentScope && Array.isArray(currentScope.successionTransfers) ? currentScope.successionTransfers : []
            scope = { ...currentScope, successionTransfers: [...transfers,
              { fromControlEpoch: current.controlEpoch, claim, revocations: authority.revocations }] }
            meshRustRuntime().state.validateScopeAuthority(scope, Date.now())
          }
          return { claim, scopeAuthoritySnapshot: scope }
        })
        await guard()
        await runtime.recordSuccessionClaim(proposal)
      }
      if (!proposal.committed) {
        const { commitWorkspaceSuccession } = await import("./workspaceOwnershipCommit")
        await commitWorkspaceSuccession({ workspaceId, source: profile.identity.personId, profile, proposal, runtime, assertActive, ensureCurrent: guard })
        await refreshHandshake(workspaceId, runtime)
      }
      if (!await retryPendingSuccession(workspaceId, runtime)) {
        runtime.scheduleSuccessionDelivery(() => retryPendingSuccession(workspaceId, runtime))
      }
    },
  }
}

/** Old endpoint records are discovery candidates; the SDK authenticates before clearing the intent. */
export async function retryPendingSuccession(workspaceId: string, runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>) {
  const proposal = await runtime.successionProposal()
  if (!proposal?.committed) return true
  const candidates = (await peerStore.listPeers(workspaceId)).filter(peer =>
    peer.personId === proposal.claim.payload.fromOwnerPersonId && Boolean(peer.endpoint))
  const endpoints = [...new Set([...(await runtime.successionDeliveryCandidates()), ...candidates.map(peer => peer.endpoint)])]
  await Promise.allSettled(endpoints.map(endpoint => runtime.deliverPendingSuccession(endpoint)))
  return !(await runtime.successionProposal())
}
