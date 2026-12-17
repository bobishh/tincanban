import { markArchiveRequired } from "./workspaceEditorUpdate"
import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { LoadedWorkspaceDocument } from "../storageTransactionAccess"
import type { WorkspaceAuthority } from "@meta-uber/mesh-workspace"
import { openWorkspaceJournal, readWorkspaceEngineCheckpoint, readWorkspaceRevisionRecord,
  requestResult, transactionDone, workspaceRevisionKey,
  type StoredCausalEvidence, type StoredWorkspaceRevision, type StoredWorkspaceSnapshot, type WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspaceCheckpoint, evaluateWorkspaceCheckpointInWorker, readWorkspaceEngineDocument } from "./workspaceEnginePolicy"

type LoadedEngineDocument = LoadedWorkspaceDocument & { revision: string }

export async function loadWorkspaceEngineDocument(workspaceId: string, purpose: "editor" | "summary" | "mirror-attachments" = "editor"): Promise<LoadedEngineDocument | null | undefined> {
  if (typeof window !== "undefined") throw new Error("Workspace engine reads require a workspace worker")
  const transaction = (await openWorkspaceJournal()).transaction(["revisions", "snapshots"])
  const done = transactionDone(transaction)
  const projection = await workspaceRevisionKey(transaction, workspaceId, "editorProjection")
  if (!projection) {
    // Catalog references can precede their first admitted projection. Never read a fenced snapshot.
    if (purpose !== "editor") { await done; return null }
    const stored = await requestResult(transaction.objectStore("revisions").get(workspaceId)) as StoredWorkspaceRevision | undefined
    await done
    if (stored?.workspaceEngine) throw new Error("Workspace access is pending. Reconnect and retry.")
    return undefined
  }
  const snapshot = await requestResult(transaction.objectStore("snapshots").get(workspaceId)) as StoredWorkspaceSnapshot | undefined
  await done
  const saved = loadSavedProjection(workspaceId, snapshot, projection[2], projection[3])
  return saved ?? loadCheckpointDocument(workspaceId, await readWorkspaceRevisionRecord(workspaceId))
}

function loadSavedProjection(workspaceId: string, snapshot: StoredWorkspaceSnapshot | undefined,
  expectedHeads: string[] | undefined, revision: string): LoadedEngineDocument | undefined {
  if (!snapshot || snapshot.heads.join() !== expectedHeads?.join()) return
  let doc: Automerge.Doc<WorkspaceDocumentV2>
  try { doc = Automerge.load<WorkspaceDocumentV2>(snapshot.bytes) }
  catch { return }
  if (doc.id === workspaceId && Automerge.getHeads(doc).sort().join() === snapshot.heads.slice().sort().join()) {
    if (snapshot.archiveRequired) markArchiveRequired(doc)
    return { doc, heads: [...snapshot.heads], revision, bytes: snapshot.bytes }
  }
  Automerge.free(doc)
}

async function loadCheckpointDocument(workspaceId: string, stored?: { workspaceEngine?: WorkspaceEngineCheckpoint; revision?: string }) {
  if (!stored?.workspaceEngine || !stored.revision) return
  const { initializePolicyBrowserRuntime } = await import("../iroh")
  await initializePolicyBrowserRuntime()
  const bytes = readWorkspaceEngineDocument(stored.workspaceEngine)
  const doc = Automerge.load<WorkspaceDocumentV2>(bytes)
  const heads = Automerge.getHeads(doc).sort()
  if (doc.id === workspaceId) return { doc, heads, revision: stored.revision, bytes }
  Automerge.free(doc)
  if (heads.length) throw new Error("Workspace engine document does not match the stored workspace")
  return null
}

export async function readWorkspacePeerRoutes(workspace: string) {
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace)
  if (!checkpoint) return []
  const { peerRoutes } = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectPeerRoutes" })
  if (!peerRoutes) throw new Error("Workspace policy did not provide signed peer routes")
  return peerRoutes
}

export async function readWorkspaceEngineAuthorizations(workspace: string, owner: WorkspaceAuthority) {
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace)
  if (!checkpoint) return
  const evaluate = typeof window === "undefined" ? evaluateWorkspaceCheckpoint : evaluateWorkspaceCheckpointInWorker
  const { editorProofs } = await evaluate(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditorEvidence" })
  if (!editorProofs) throw new Error("Workspace policy did not provide the signed journal evidence")
  return editorProofs.map(proof => attachOwner(proof, owner))
}

export function attachOwner({ grant, ...proof }: NonNullable<ReturnType<typeof evaluateWorkspaceCheckpoint>["editorProofs"]>[number], owner: WorkspaceAuthority) {
  return { ...proof, ...(grant ? { grant } : {}), ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates }
}

export function readWorkspaceEngineReviewEvidence(checkpoint: WorkspaceEngineCheckpoint) {
  const { reviewEvidence } =
    evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectReviewEvidence" })
  if (!reviewEvidence) throw new Error("Workspace policy did not provide review evidence")
  const { rawDocument, admittedDocument, decisions } = reviewEvidence
  const evidence: StoredCausalEvidence & { admittedBytes: Uint8Array } = {
    bytes: Uint8Array.from(rawDocument), admittedBytes: Uint8Array.from(admittedDocument), decisions,
  }
  return evidence
}
