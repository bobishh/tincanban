import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceAdmissionBase, WorkspaceChangeAuthorization } from "../product-replica"
import { causalReviewMetadata, hasUnresolvedCausalChanges } from "../stateCausalReviewMetadata"
import { retainedWorkspaceDeltaBase } from "../stateDeltaAdmission"
import type { WorkspaceCommitCommand } from "../storageCommitSupport"
import type { StoredCausalEvidence } from "../storageJournal"
import type { WorkspaceTransactionContext } from "../storageTransactionAccess"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { evaluateIncomingWorkspaceAdmission, evaluatePreparedWorkspaceAdmission, exportDocumentAuthorizationBundle,
  localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { prepareLocalCausalSource } from "./workspaceCausalSource"
import { mergeAuthorizationRecords } from "./workspaceChangeProofStore"

type Document = Automerge.Doc<WorkspaceDocumentV2>
type AdmissionProfile = Pick<LocalProfile, "identity" | "certificate">
export type VerifiedMigrationFrontier = WorkspaceAdmissionBase & { credentialFingerprint: string }
export type LocalSnapshotCommit = { command: WorkspaceCommitCommand; authorizations: WorkspaceChangeAuthorization[]; profile: AdmissionProfile;
  reviewedChangeHash?: string; migrationFrontier?: VerifiedMigrationFrontier }

export async function appendJournalReview(base: Document, command: WorkspaceCommitCommand, sourceHash: string,
  authorizations: WorkspaceChangeAuthorization[], previous: StoredCausalEvidence | null): Promise<StoredCausalEvidence> {
  if (!previous || !authorizations[0]) throw new Error("Workspace review evidence is unavailable")
  const { changeHash } = command.receipt
  const source = await prepareLocalCausalSource({ workspaceId: base.id, ownerPersonId: base.ownerPersonId,
    baseHeads: Automerge.getHeads(base).sort(), evidenceBytes: previous.bytes, changeHash, changeBytes: command.changeBytes },
    async () => Automerge.clone(base))
  const role = authorizations[0].grant?.payload.role ?? "owner"
  return {
    bytes: source.rawBytes,
    decisions: [...previous.decisions, { hash: changeHash, status: { type: "admitted", role } }],
    authorizationEvidence: mergeAuthorizationRecords(previous.authorizationEvidence as WorkspaceChangeAuthorization[] ?? [], authorizations),
    ...causalReviewMetadata(previous, sourceHash, changeHash),
  }
}

export async function prepareLocalSnapshot(base: Document, edited: Document, input: LocalSnapshotCommit,
  history: Pick<WorkspaceTransactionContext, "readDeltaWorkspace" | "capturedFrontier" | "capturedRevision">,
  receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined, previous: StoredCausalEvidence | null) {
  const { profile, authorizations, command, migrationFrontier, reviewedChangeHash } = input
  const bundle = await exportDocumentAuthorizationBundle(base, profile)
  bundle.records = mergeAuthorizationRecords(bundle.records, authorizations)
  const retained = migrationFrontier ?? (previous?.admissionCheckpoint?.incremental
    ? await retainedWorkspaceDeltaBase(base, history, (await localWorkspaceAdmissionAuthority(base, profile)).credentialFingerprint)
    : undefined)
  const prior = (previous?.authorizationEvidence ?? []) as WorkspaceChangeAuthorization[]
  const admission = await admitLocalEdit(base, edited, command, bundle, prior, receivedBasis, previous ?? undefined, retained, !migrationFrontier)
  const decision = admission.decisions.find(item => item.hash === command.receipt.changeHash)
  if (decision?.status.type !== "admitted") throw new Error(decision
    ? `Local change failed causal admission: ${decision.status.reason}` : "Local change missing from causal admission")
  const evidence = { bytes: admission.rawBytes, decisions: admission.decisions, authorizationEvidence: admission.authorizationEvidence,
    admissionCheckpoint: admission.admissionCheckpoint, ...causalReviewMetadata(previous, reviewedChangeHash, command.receipt.changeHash) }
  return { admission, evidence }
}

async function admitLocalEdit(base: Document, edited: Document, command: WorkspaceCommitCommand,
  bundle: Awaited<ReturnType<typeof exportDocumentAuthorizationBundle>>, prior: WorkspaceChangeAuthorization[],
  receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined, previous: StoredCausalEvidence | undefined,
  retained: VerifiedMigrationFrontier | undefined, preserveUnresolved: boolean) {
  // Pending and quarantined branches are absent from the editable projection.
  if (preserveUnresolved && previous && hasUnresolvedCausalChanges(previous)) {
    const source = await prepareLocalCausalSource({ workspaceId: base.id, ownerPersonId: base.ownerPersonId,
      baseHeads: Automerge.getHeads(base).sort(), evidenceBytes: previous.bytes, changeHash: command.receipt.changeHash,
      changeBytes: command.changeBytes }, async () => Automerge.clone(base))
    return evaluatePreparedWorkspaceAdmission(source, bundle, prior, receivedBasis, previous, retained)
  }
  return evaluateIncomingWorkspaceAdmission(base, edited, bundle, prior, receivedBasis, previous, retained)
}
