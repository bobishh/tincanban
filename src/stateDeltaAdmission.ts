import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "./domain/identity"
import { canonicalizeJson } from "./domain/identity"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { WorkspaceRevisionConflict, checkStorageFailureHook, type WorkspaceStorage, type WorkspaceTransactionContext } from "./storage"
import { claimWorkspaceTransaction, resolveWorkspaceTransactionClaim } from "./storageTransactionClaims"
import { stateRuntime } from "./stateContext"
import type { WorkspaceDeltaFrontier } from "./workspaceDeltaJournal"
import { localWorkspaceAdmissionAuthority } from "./sync/changeAuthorization"
import { admissionPolicy } from "./sync/workspaceAdmissionCheckpoint"
import { prepareWorkspaceDelta } from "./workspaceDeltaJournal"
import type { ChangeProof, TransactionReceipt } from "./domain/model"
import type { WorkspaceChangeAuthorization } from "./sync/workspaceChangeProofStore"
import type { WorkspaceAdmissionBase } from "./product-replica"
import type { WorkspaceRole } from "./domain/permissions"
import { meshTrace } from "./sync/meshTrace"
import { bindIncomingPacketDeltaBasis } from "./stateIncomingPacketCache"
import { matchesWorkspaceAdmissionAuthority } from "./sync/authorityFingerprint"
import { workspaceEditorHeads } from "./workspaceEditorDocument"

type Validated = { generation: string; basisHash: string; authority: string; descriptor: string }
type AdmissionProfile = Pick<LocalProfile, "identity" | "certificate">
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
  if (await storage.readWorkspaceEngineCheckpoint(workspaceId) || await storage.readDeltaFrontier(workspaceId)) return
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    if (typeof window === "undefined") {
      const loaded = await transaction.loadWorkspaceDoc()
      if (!loaded) return
      try { await reusableDeltaAdmission(loaded.doc, transaction, profile) }
      finally { Automerge.free(loaded.doc) }
      return
    }
    await checkDeltaAdmissionInWorker(transaction, true, false, undefined, profile)
  })
}

/** Validate a basis once. Later commands check only current authority and the durable local frontier. */
export async function reusableDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext, profile?: AdmissionProfile, repair = true): Promise<WorkspaceDeltaFrontier | undefined> {
  const frontier = await transaction.readDeltaFrontier()
  if (!frontier) {
    if (!repair) return
    if (typeof window === "undefined") return installDeltaAdmission(doc, transaction, profile)
    return checkDeltaAdmissionInWorker(transaction, true, false, Automerge.getHeads(doc).sort(), profile)
  }
  if (!frontierMatchesDocument(frontier, doc) || frontier.invalidated && !repair) return
  const current = await localWorkspaceAdmissionAuthority(doc, profile)
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, current.fingerprint)) return
  const previous = validated.get(doc.id)
  if (!frontier.invalidated && previous?.descriptor === canonicalizeJson(frontier)) return frontier
  const knownBasis = matchesBasis(previous, frontier)
  if (typeof window === "undefined") {
    const { validateSavedDeltaAdmission } = await import("./sync/workspaceDeltaAdmissionOperation")
    const verified = await validateSavedDeltaAdmission(doc, transaction, frontier, knownBasis, profile)
    if (verified) rememberDeltaAdmission(verified)
    return verified
  }
  return checkDeltaAdmissionInWorker(transaction, repair, knownBasis, Automerge.getHeads(doc).sort(), profile)
}

async function checkDeltaAdmissionInWorker(transaction: WorkspaceTransactionContext, repair: boolean, knownBasis: boolean,
  heads: string[] | undefined, profile?: AdmissionProfile) {
  const { workspaceId, capturedRevision: revision, capturedFrontier: frontier, capturedBaselineId: baselineId } = transaction
  const session = stateRuntime.currentProfile
  let ensureClaim: (() => void) | undefined
  const ensureSession = () => {
    if (session !== stateRuntime.currentProfile) throw new Error("Identity changed during delta admission")
  }
  const { checkStoredDeltaAdmissionInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  const result = await checkStoredDeltaAdmissionInWorker({ workspaceId, basis: { revision, frontier, baselineId }, heads,
    repair, knownBasis, profile: profile && { identity: profile.identity, certificate: profile.certificate } }, () => {
    ensureSession()
    checkStorageFailureHook()
    const claim = claimWorkspaceTransaction(transaction as object, workspaceId)
    ensureClaim = resolveWorkspaceTransactionClaim(claim, workspaceId).ensureCurrent
  })
  ensureSession()
  ensureClaim?.()
  if (!result) return
  if (result.installed) bindIncomingPacketDeltaBasis(workspaceId, revision, result.frontier)
  rememberDeltaAdmission(result.frontier)
  return result.frontier
}

/** Open the committed journal under the authority that originally admitted it. */
export async function retainedWorkspaceDeltaBase(doc: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: Pick<WorkspaceTransactionContext, "readDeltaWorkspace" | "capturedFrontier" | "capturedRevision">,
  credentialFingerprint: string): Promise<(WorkspaceAdmissionBase & { credentialFingerprint: string }) | undefined> {
  const request = { frontier: transaction.capturedFrontier, heads: workspaceEditorHeads(doc).sort(), credentialFingerprint }
  if (typeof window === "undefined") {
    const { reassembleRetainedDeltaBase } = await import("./sync/workspaceDeltaAdmissionOperation")
    return reassembleRetainedDeltaBase(request, () => transaction.readDeltaWorkspace())
  }
  const { readRetainedDeltaBaseInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  return readRetainedDeltaBaseInWorker({ ...request, workspaceId: doc.id, revision: transaction.capturedRevision })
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
  transaction: WorkspaceTransactionContext, role?: WorkspaceRole, reviewedChangeHash?: string, beforeWrite?: () => Promise<void>) {
  if (role === undefined || reviewedChangeHash !== undefined) return
  const frontier = await reusableDeltaAdmission(base, transaction, profile, false)
  if (!frontier) return
  const { assertLocalCommandTransition } = await import("./sync/localCommandTransition")
  await assertLocalCommandTransition(base, created.newDoc, created.receipt, changeBytes, authorizations, role, profile)
  const delta = await prepareWorkspaceDelta(frontier, { receipt: created.receipt, changeBytes, proof: created.proof,
    authorizations, role, title: created.newDoc.title, archivedAt: created.newDoc.archivedAt ?? null })
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, (await localWorkspaceAdmissionAuthority(base, profile)).fingerprint))
    throw new Error("Workspace authority changed during validation. Retry synchronization.")
  await beforeWrite?.()
  rememberDeltaAdmission(await transaction.commitDelta(frontier, delta, created.newDoc))
  const { inheritLocalMoveAccess } = await import("./sync/workspaceAccess")
  inheritLocalMoveAccess(base, created.newDoc)
  meshTrace("workspace.admission.local-extended", { workspaceId: base.id, changeId: created.receipt.changeHash, checkedChanges: 1 })
  return created.newDoc
}

async function installDeltaAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext, profile?: AdmissionProfile) {
  if (typeof window === "undefined") {
    const { prepareDeltaBasis } = await import("./sync/workspaceDeltaAdmissionOperation")
    const prepared = await prepareDeltaBasis(doc, transaction, profile)
    if (!prepared) return
    const { snapshot, frontier, proofs } = prepared
    if (!await transaction.installDeltaBasis(snapshot, frontier, proofs, doc)) throw new WorkspaceRevisionConflict()
    bindIncomingPacketDeltaBasis(doc.id, transaction.capturedRevision, frontier)
    rememberDeltaAdmission(frontier)
    return frontier
  }
  throw new Error("Stored delta preparation requires a worker")
}
