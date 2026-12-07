import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "./domain/identity"
import { canonicalizeJson } from "./domain/identity"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { WorkspaceRevisionConflict, type WorkspaceStorage, type WorkspaceTransactionContext } from "./storage"
import { createDeltaBasis, type WorkspaceDeltaFrontier } from "./workspaceDeltaJournal"
import { basisRecords, mergeAuthorizationRecords } from "./sync/workspaceChangeProofStore"
import { localWorkspaceAdmissionAuthority, storedWorkspaceAdmissionIsCurrent,
  storedWorkspaceAdmissionSourceIsCurrent } from "./sync/changeAuthorization"
import { admissionPolicy, hasOnlyStoredAdmissionProofs } from "./sync/workspaceAdmissionCheckpoint"
import { assertLocalCommandTransition } from "./sync/localCommandTransition"
import { prepareWorkspaceDelta } from "./workspaceDeltaJournal"
import type { ChangeProof, TransactionReceipt } from "./domain/model"
import type { WorkspaceChangeAuthorization } from "./sync/workspaceChangeProofStore"
import type { WorkspaceAdmissionBase } from "./product-replica"
import type { WorkspaceRole } from "./domain/permissions"
import { meshTrace } from "./sync/meshTrace"
import { bindIncomingPacketDeltaBasis } from "./stateIncomingPacketCache"
import { matchesWorkspaceAdmissionAuthority } from "./sync/authorityFingerprint"

type Validated = { generation: string; basisHash: string; authority: string; descriptor: string }
const validated = new Map<string, Validated>()

function rememberDeltaAdmission(frontier: WorkspaceDeltaFrontier) {
  validated.delete(frontier.workspaceId)
  validated.set(frontier.workspaceId, { generation: frontier.generation, basisHash: frontier.basisHash,
    authority: frontier.authorityFingerprint, descriptor: canonicalizeJson(frontier) })
  if (validated.size > 8) validated.delete(validated.keys().next().value!)
}

/** Install a verified basis separately: its final write consumes the transaction claim. */
export async function prepareLocalDeltaAdmission(workspaceId: string, storage: WorkspaceStorage, profile: LocalProfile): Promise<void> {
  // Preparation only installs a missing basis. The command transaction validates
  // any existing frontier against its current document and authority before use.
  if (await storage.readDeltaFrontier(workspaceId)) return
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const loaded = await transaction.loadWorkspaceDoc()
    if (!loaded) return
    try { await reusableDeltaAdmission(loaded.doc, transaction, profile) }
    finally { Automerge.free(loaded.doc) }
  })
}

/** Validate a basis once. Later commands check only current authority and the durable local frontier. */
export async function reusableDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext, profile?: LocalProfile, repair = true): Promise<WorkspaceDeltaFrontier | undefined> {
  const frontier = await transaction.readDeltaFrontier()
  if (!frontier) return repair ? installDeltaAdmission(doc, transaction, profile) : undefined
  if (!frontierMatchesDocument(frontier, doc) || frontier.invalidated && !repair) return
  return validateDeltaAdmission(doc, transaction, frontier, profile)
}

async function validateDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>, transaction: WorkspaceTransactionContext,
  frontier: WorkspaceDeltaFrontier, profile?: LocalProfile): Promise<WorkspaceDeltaFrontier | undefined> {
  const current = await localWorkspaceAdmissionAuthority(doc, profile)
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, current.fingerprint)) return
  const previous = validated.get(doc.id)
  if (!frontier.invalidated && previous?.descriptor === canonicalizeJson(frontier)) return frontier
  const checked = await transaction.readDeltaWorkspace()
  if (!checked || canonicalizeJson(checked.frontier) !== canonicalizeJson(frontier)) return
  // Another tab may have appended verified local commands to this exact basis.
  if (frontier.invalidated || frontier.authorityFingerprint !== current.fingerprint) {
    if (!await canRestoreDeltaAdmission(doc, transaction, checked, current.credentialFingerprint)) return
  } else if (!matchesBasis(previous, frontier)) {
    const receivedBasis = await transaction.getVerifiedReceivedHistoryBaseline()
    const { inspectDocument } = await import("./sync/workspaceDocumentWorkerClient")
    const basis = await inspectDocument({ kind: "metadata", bytes: checked.basis.bytes })
    if (basis.id !== doc.id) return
    const proofs = await basisRecords(doc.id)
    const evidence = checked.basis.causalEvidence!
    const bundle = { version: 1 as const, records: mergeAuthorizationRecords(proofs,
      evidence.authorizationEvidence as typeof proofs ?? []), authority: current.authority }
    if (!await storedWorkspaceAdmissionSourceIsCurrent(basis, basis.heads, evidence, bundle, proofs, receivedBasis)) return
  }
  if ((await localWorkspaceAdmissionAuthority(doc, profile)).fingerprint !== current.fingerprint) return
  rememberDeltaAdmission(frontier)
  return frontier
}

/** Open the committed journal under the authority that originally admitted it. */
export async function retainedWorkspaceDeltaBase(doc: Automerge.Doc<WorkspaceDocumentV2>, transaction: WorkspaceTransactionContext,
  credentialFingerprint: string): Promise<(WorkspaceAdmissionBase & { credentialFingerprint: string }) | undefined> {
  const saved = await transaction.readDeltaWorkspace()
  if (!saved || !frontierMatchesDocument(saved.frontier, doc) ||
      canonicalizeJson(saved.frontier) !== canonicalizeJson(transaction.capturedFrontier)) return
  const { retainedAdmissionBase } = await import("./sync/workspaceAdmissionReuse")
  const basis = await retainedAdmissionBase(saved.basis.heads, saved.basis.causalEvidence, credentialFingerprint)
  if (!basis) return
  const decisions = [...basis.decisions, ...saved.deltas.map(({ command }) => ({
    hash: command.receipt.changeHash, status: { type: "admitted" as const, role: command.role },
  }))]
  const records = mergeAuthorizationRecords(basis.records, saved.deltas.flatMap(delta => delta.command.authorizations))
  return { document: Automerge.save(doc), heads: saved.frontier.heads, decisions, records,
    authorityIdentity: basis.authorityIdentity, credentialFingerprint }
}

/** The verified local chain may survive an authority rewrite that adds no policy evidence. */
async function canRestoreDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>, transaction: WorkspaceTransactionContext,
  saved: NonNullable<Awaited<ReturnType<WorkspaceTransactionContext["readDeltaWorkspace"]>>>,
  credentialFingerprint: string): Promise<boolean> {
  const { basis, deltas } = saved
  if (basis.receivedHistory) return false
  const { retainedAdmissionBase } = await import("./sync/workspaceAdmissionReuse")
  const retained = await retainedAdmissionBase(basis.heads, basis.causalEvidence, credentialFingerprint)
  if (!retained) return false

  // Unknown raw commands and proofs still need admission even when the visible
  // projection has the same heads.
  const changes = await transaction.listChanges()
  if (changes.some(change => !Automerge.hasHeads(doc, [change.changeHash]) ||
    Automerge.decodeChange(change.bytes).hash !== change.changeHash)) return false
  const checkedProofs = [...retained.records, ...deltas.flatMap(delta => delta.command.authorizations)]
  return hasOnlyStoredAdmissionProofs(await basisRecords(doc.id), checkedProofs)
}

function frontierMatchesDocument(frontier: WorkspaceDeltaFrontier, doc: Automerge.Doc<WorkspaceDocumentV2>): boolean {
  return frontier.policy === admissionPolicy() &&
    frontier.heads.join() === Automerge.getHeads(doc).sort().join()
}

function matchesBasis(previous: Validated | undefined, frontier: WorkspaceDeltaFrontier) {
  return previous?.generation === frontier.generation && previous.basisHash === frontier.basisHash && previous.authority === frontier.authorityFingerprint
}

export async function persistDeltaCommand(base: Automerge.Doc<WorkspaceDocumentV2>,
  created: { newDoc: Automerge.Doc<WorkspaceDocumentV2>; receipt: TransactionReceipt; proof: ChangeProof },
  changeBytes: Uint8Array, authorizations: WorkspaceChangeAuthorization[], profile: LocalProfile,
  transaction: WorkspaceTransactionContext, role?: WorkspaceRole, reviewedChangeHash?: string) {
  if (role === undefined || reviewedChangeHash !== undefined) return
  const frontier = await reusableDeltaAdmission(base, transaction, profile, false)
  if (!frontier) return
  await assertLocalCommandTransition(base, created.newDoc, created.receipt, changeBytes, authorizations, role, profile)
  const delta = await prepareWorkspaceDelta(frontier, { receipt: created.receipt, changeBytes, proof: created.proof,
    authorizations, role, title: created.newDoc.title, archivedAt: created.newDoc.archivedAt ?? null })
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, (await localWorkspaceAdmissionAuthority(base, profile)).fingerprint))
    throw new Error("Workspace authority changed during validation. Retry synchronization.")
  rememberDeltaAdmission(await transaction.commitDelta(frontier, delta, created.newDoc))
  const { inheritLocalMoveAccess } = await import("./sync/workspaceAccess")
  inheritLocalMoveAccess(base, created.newDoc)
  meshTrace("workspace.admission.local-extended", { workspaceId: base.id, changeId: created.receipt.changeHash, checkedChanges: 1 })
  return created.newDoc
}

async function installDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext, profile?: LocalProfile) {
  const receivedBasis = await transaction.getVerifiedReceivedHistoryBaseline()
  const snapshot = await transaction.readWorkspaceBasisSnapshot()
  const evidence = snapshot?.causalEvidence
  if (!snapshot || !evidence?.admissionCheckpoint || evidence.admissionCheckpoint.incremental ||
    evidence.admissionCheckpoint.policy !== admissionPolicy() || evidence.decisions.some(decision => decision.status.type !== "admitted") ||
    snapshot.heads.join() !== Automerge.getHeads(doc).sort().join()) return
  const current = await localWorkspaceAdmissionAuthority(doc, profile)
  const proofs = await basisRecords(doc.id)
  const bundle = { version: 1 as const, records: mergeAuthorizationRecords(proofs,
    evidence.authorizationEvidence as typeof proofs ?? []), authority: current.authority }
  if (!await storedWorkspaceAdmissionIsCurrent(doc, evidence, bundle, proofs, receivedBasis)) return
  const frontier = await createDeltaBasis(snapshot, current.fingerprint)
  if ((await localWorkspaceAdmissionAuthority(doc, profile)).fingerprint !== current.fingerprint) return
  if (!await transaction.installDeltaBasis(snapshot, frontier, proofs, doc)) throw new WorkspaceRevisionConflict()
  bindIncomingPacketDeltaBasis(doc.id, transaction.capturedRevision, frontier)
  rememberDeltaAdmission(frontier)
  return frontier
}
