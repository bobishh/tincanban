import * as Automerge from "@automerge/automerge/slim"
import { requestWorkspaceCommitGuard } from "./workspaceCommitGuard"
import { validateWorkspaceDoc, type WorkspaceDocumentV2 } from "../domain/model"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { rememberIncomingPacket } from "../stateIncomingReuse"
import type { VerifiedIncomingAdmission } from "../stateIncomingReuseEquality"
import type { WorkspaceTransactionContext } from "../storage"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError } from "../workspaceAvailability"
import { meshTrace } from "./meshTrace"
import { incomingWorkspaceChangeHashes } from "./workspaceAdmissionReuse"
import { withStoredIncomingWorkspace, type IncomingWorkspacePreflight, type PreparedWorkspace } from "./workspaceIncomingAdmission"
import { createWorkspaceEditorUpdate, type WorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import { readWorkspaceEngineDocument } from "./workspaceEngineCheckpoint"
import { receiveWorkspaceEngineBootstrap } from "./workspaceEngineJournal"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { workspaceEngineHistoryLineage } from "./workspaceEngineHistory"

export type IncomingWorkspaceCommitRequest = Omit<IncomingWorkspacePreflight, "kind" | "reuseGuard"> & {
  kind: "incoming-workspace-commit"
  guard: MessagePort
}

type IncomingProjection = { heads: string[]; hashes: string[]; editor?: WorkspaceEditorUpdate }
export type IncomingWorkspaceCommitResult =
  | { phase: "unadmitted"; error: string; boundaryPending: boolean }
  | { phase: "committed"; revision: string | null; projection?: IncomingProjection; packetReusable?: boolean }

type CommitDocument = Automerge.Doc<WorkspaceDocumentV2>
type CommittedWorkspace = { doc: CommitDocument; credentialFingerprint: string; replay: VerifiedIncomingAdmission;
  heads: string[]; hashes: string[]; publish: boolean; priorRevision?: string }

export async function persistPreparedIncomingWorkspace(prepared: PreparedWorkspace, transaction: WorkspaceTransactionContext,
  beforeCommit: (writing: boolean) => Promise<void>, onCommit: (result: CommittedWorkspace, transfer: () => void) => Promise<void>,
  profile?: IncomingWorkspacePreflight["profile"]) {
  let doc: CommitDocument | undefined
  let transferred = false
  const transfer = () => { transferred = true }
  const { local, remote, receivedBasis } = prepared
  try {
    if (prepared.phase === "unchanged") {
      doc = prepared.local
      await assertReceivedBasis(transaction, receivedBasis)
      await beforeCommit(false)
      await onCommit({ doc, credentialFingerprint: prepared.credentialFingerprint, replay: prepared.replay,
        heads: Automerge.getHeads(doc), hashes: [], publish: false, priorRevision: transaction.capturedRevision ?? undefined }, transfer)
      meshTrace("workspace.admission.frontier-reused", { workspaceId: transaction.workspaceId, incremental: prepared.incremental ?? false })
      return
    }
    const { admission } = prepared
    const heads = [...admission.authorizedHeads].sort()
    doc = heads.join() === Automerge.getHeads(remote).sort().join() ? remote : Automerge.load<WorkspaceDocumentV2>(admission.authorizedDocument)
    const validation = validateWorkspaceDoc(doc)
    if (!validation.ok) throw new WorkspaceDocumentRejectedError(validation.error)
    if (local && remote.ownerPersonId !== local.ownerPersonId) throw new Error("Workspace ownership cannot change through sync.")
    await assertReceivedBasis(transaction, receivedBasis)
    const documentChanged = !local || heads.join() !== Automerge.getHeads(local).sort().join()
    const engine = await admitIncomingToJournal(doc, admission, transaction, receivedBasis, heads, profile)
    await beforeCommit(true)
    const { proofChanged, causalChanged } = await transaction.commitWorkspace(doc, admission.authorizedDocument,
      admission.verifiedAuthorizations, undefined, { bytes: admission.rawBytes, decisions: admission.decisions,
        authorizationEvidence: admission.authorizationEvidence, admissionCheckpoint: admission.admissionCheckpoint },
      undefined, undefined, undefined, engine)
    const hashes = documentChanged ? local ? incomingWorkspaceChangeHashes(local, doc) : heads : []
    await onCommit({ doc, credentialFingerprint: admission.credentialFingerprint, replay: admission,
      heads, hashes, publish: documentChanged || proofChanged || causalChanged }, transfer)
  } finally { releaseCommitDocuments([remote, local, doc], transferred ? doc : undefined) }
}

async function admitIncomingToJournal(doc: CommitDocument, admission: Extract<PreparedWorkspace, { phase: "ready" }>["admission"],
  transaction: WorkspaceTransactionContext, receivedBasis: PreparedWorkspace["receivedBasis"], heads: string[],
  profile?: IncomingWorkspacePreflight["profile"]) {
  const previousEngine = await transaction.readEngineCheckpoint()
  let engine = previousEngine
  if (profile && typeof indexedDB !== "undefined") {
    const workspace = transaction.workspaceId
    let baselines: Awaited<ReturnType<typeof workspaceEngineHistoryLineage>> | undefined
    if (receivedBasis) {
      const repository = createReceivedHistoryBaselineRepository(workspace, () => {})
      const head = await repository.readActive()
      if (!head || head.baselineId !== receivedHistoryBasisIdentity(receivedBasis)?.baselineId) {
        throw new Error("The shared workspace archive no longer matches the received baseline")
      }
      baselines = await workspaceEngineHistoryLineage(workspace, head,
        await repository.readArchiveRecords(), () => {})
    }
    engine = await receiveWorkspaceEngineBootstrap(doc, admission.authorizedDocument, profile,
      admission.verifiedAuthorizations, previousEngine, baselines)
  }
  if (engine) {
    const authoritative = Automerge.load(readWorkspaceEngineDocument(engine))
    try {
      if (Automerge.getHeads(authoritative).sort().join() !== heads.join()) {
        throw new Error("The shared workspace journal has not admitted this frontier")
      }
    } finally { Automerge.free(authoritative) }
  }
  return engine
}

function releaseCommitDocuments(documents: Array<CommitDocument | undefined>, transferred?: CommitDocument) {
  for (const document of new Set(documents)) {
    if (document && document !== transferred) Automerge.free(document)
  }
}

async function assertReceivedBasis(transaction: WorkspaceTransactionContext, admitted: PreparedWorkspace["receivedBasis"]) {
  if (!admitted) return
  const current = await transaction.getVerifiedReceivedHistoryBaseline()
  if (!current || receivedHistoryBasisIdentity(current)?.baselineId !== receivedHistoryBasisIdentity(admitted)?.baselineId) {
    throw new Error("Received history basis changed during workspace admission")
  }
}

export async function commitStoredIncomingWorkspace(request: IncomingWorkspaceCommitRequest): Promise<IncomingWorkspaceCommitResult> {
  let admitted = false
  try {
    return await withStoredIncomingWorkspace(request, async (prepared, storage, transaction) => {
      admitted = true
      if (!prepared) {
        await requestWorkspaceCommitGuard(request.guard, false)
        return { phase: "committed", revision: transaction.capturedRevision, packetReusable: true }
      }
      let activeHeads: string[] | null = null
      let result: IncomingWorkspaceCommitResult = { phase: "committed", revision: null }
      await persistPreparedIncomingWorkspace(prepared, transaction, async writing => {
        activeHeads = await requestWorkspaceCommitGuard(request.guard, writing)
      }, async committed => {
        const revision = await storage.readWorkspaceRevision(request.workspaceId) ?? null
        const remembered = await rememberIncomingPacket(request.packet, committed.doc, storage, committed.credentialFingerprint,
          request.profile, committed.replay, transaction.capturedBaselineId, committed.priorRevision ?? revision ?? undefined).catch(() => undefined)
        result = { phase: "committed", revision, packetReusable: remembered === true,
          projection: committedProjection(committed, activeHeads, revision ?? undefined) }
      }, request.profile)
      return result
    })
  } catch (error) {
    if (admitted || error instanceof WorkspaceDocumentRejectedError) throw error
    return { phase: "unadmitted", error: error instanceof Error ? error.message : String(error),
      boundaryPending: error instanceof WorkspaceBoundaryPendingError }
  } finally { request.guard.close() }
}

function committedProjection(committed: CommittedWorkspace, activeHeads: string[] | null, revision: string | undefined): IncomingProjection | undefined {
  const { heads, hashes, doc } = committed
  if (activeHeads && heads.join() !== activeHeads.join()) {
    return { heads, hashes, editor: createWorkspaceEditorUpdate(doc, revision, activeHeads) }
  }
  if (committed.publish) return { heads, hashes }
}
