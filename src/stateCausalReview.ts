import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "./domain/identity"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { assertWorkspaceCapability, assertWorkspaceTransition, type WorkspaceRole } from "./domain/permissions"
import { executeReviewedWorkspaceChange, type ExecuteResult } from "./domain/commands"
import {
  localChangeAuthorityGrantHash,
  workspaceAuthorityIsInvalid,
  workspaceRole,
} from "./sync/changeAuthorization"
import { defaultStorage, type WorkspaceStorage } from "./storage"
import { stateRuntime } from "./stateContext"
import type { WorkspaceTransactionContext } from "./storage"

import { inspectDocument } from "./sync/workspaceDocumentWorkerClient"

type CreatedLocalChange = Extract<ExecuteResult, { ok: true }>['value']
let reviewRefresh = 0
export type CausalReviewCallbacks = {
  latestWorkspaceDocument: (workspaceId: string, storage: WorkspaceStorage, transaction: WorkspaceTransactionContext) => Promise<Automerge.Doc<WorkspaceDocumentV2>>
  // Persistence returns `created.newDoc` unchanged when all changes are admitted,
  // otherwise it returns a separately loaded authorized projection.
  persistNewLocalChange: (base: Automerge.Doc<WorkspaceDocumentV2>, created: CreatedLocalChange,
    profile: LocalProfile, storage: WorkspaceStorage, reviewedChangeHash: string | undefined, localRole: WorkspaceRole | undefined,
    transaction: WorkspaceTransactionContext) => Promise<Automerge.Doc<WorkspaceDocumentV2>>
  updateReactiveState: (doc: Automerge.Doc<WorkspaceDocumentV2>) => void
  notifyLocalChanges: (workspaceId?: string) => void
}

export async function refreshCausalReview(storage = defaultStorage, workspaceId = stateRuntime.activeDoc?.id): Promise<void> {
  if (stateRuntime.activeDoc && workspaceId !== stateRuntime.activeDoc.id) return
  const request = ++reviewRefresh
  if (!workspaceId) {
    stateRuntime.causalReview.value = []
    return
  }
  const stillSelected = () => request === reviewRefresh && stateRuntime.activeDoc?.id === workspaceId
  const invalid = await workspaceAuthorityIsInvalid(workspaceId)
  if (!stillSelected()) return
  if (invalid) {
    stateRuntime.causalReview.value = []
    stateRuntime.causalReviewError.value = "Workspace authority is unavailable. Showing the last admitted content read-only."
    return
  }
  const evidence = await storage.loadCausalEvidence(workspaceId)
  if (!stillSelected()) return
  try {
    const review = evidence?.decisions.some(decision => decision.status.type !== "admitted")
      ? await inspectDocument({ kind: "causal-preview", evidence: reviewEvidence(evidence) }) : []
    if (!stillSelected()) return
    stateRuntime.causalReview.value = review
    stateRuntime.causalReviewError.value = ""
  } catch {
    if (!stillSelected()) return
    stateRuntime.causalReview.value = []
    stateRuntime.causalReviewError.value = "Workspace change review could not load. Reload to retry."
  }
}

export async function setCausalChangeDismissed(changeHash: string, dismissed: boolean, storage = defaultStorage): Promise<void> {
  const workspaceId = stateRuntime.activeDoc?.id
  if (!workspaceId) throw new Error("Workspace not hydrated")
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const evidence = await transaction.loadCausalEvidence()
    const decision = evidence?.decisions.find(item => item.hash === changeHash)
    if (!evidence || !decision || decision.status.type === "admitted") throw new Error("Workspace change history is unavailable")
    const dismissedHashes = new Set(evidence.dismissedHashes ?? [])
    if (dismissed) dismissedHashes.add(changeHash)
    else dismissedHashes.delete(changeHash)
    const loaded = await transaction.loadWorkspaceDoc()
    if (!loaded) throw new Error("Workspace content is unavailable")
    try {
      await transaction.commitWorkspace(loaded.doc, Automerge.save(loaded.doc), [], undefined, {
        ...evidence, dismissedHashes: [...dismissedHashes].sort(),
      })
    } finally { Automerge.free(loaded.doc) }
    if (stateRuntime.activeDoc?.id === workspaceId) await refreshCausalReview(storage, workspaceId)
  })
}

export async function reviewCausalChange(changeHash: string, storage: WorkspaceStorage, callbacks: CausalReviewCallbacks): Promise<void> {
  const workspaceId = stateRuntime.activeDoc?.id
  const profile = stateRuntime.currentProfile
  if (!workspaceId || !profile) throw new Error("Workspace not hydrated")
  await storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const evidence = await transaction.loadCausalEvidence()
    if (!evidence) throw new Error("No quarantined workspace history is available")
    const decision = evidence.decisions.find(item => item.hash === changeHash)
    if (decision?.status.type !== "quarantined") throw new Error("Only quarantined changes can be reviewed")
    const patch = await inspectDocument({ kind: "causal-patch", evidence: reviewEvidence(evidence), changeHash })
    const borrowed = stateRuntime.activeDoc?.id === workspaceId ? stateRuntime.activeDoc : null
    let base: Automerge.Doc<WorkspaceDocumentV2> | undefined
    let createdDocument: Automerge.Doc<WorkspaceDocumentV2> | undefined
    let next: Automerge.Doc<WorkspaceDocumentV2> | undefined
    let transferred: Automerge.Doc<WorkspaceDocumentV2> | undefined
    try {
      const latest = await callbacks.latestWorkspaceDocument(workspaceId, storage, transaction)
      base = latest
      const role = await workspaceRole(latest, profile)
      ensureContentWrite(role)
      const authorityGrantHash = await localChangeAuthorityGrantHash(workspaceId, profile.identity.personId)
      const { localCommandSigningContext } = await import("./sync/localCommandSigning")
      const signingContext = await localCommandSigningContext(latest, profile, async () => { ensureContentWrite(await workspaceRole(latest, profile)) })
      const result = await executeReviewedWorkspaceChange(latest, changeHash, patch, profile, authorityGrantHash, signingContext)
      if (!result.ok) throw new Error(`Review failed: [${result.error.code}] ${result.error.message}`)
      createdDocument = result.value.newDoc
      assertWorkspaceTransition(role, latest, result.value.newDoc)
      const persisted = await callbacks.persistNewLocalChange(latest, result.value, profile, storage, changeHash, undefined, transaction)
      next = persisted
      if (stateRuntime.activeDoc?.id === workspaceId) {
        transferred = persisted
        callbacks.updateReactiveState(persisted)
      }
      await refreshCausalReview(storage, workspaceId)
      stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId })
      callbacks.notifyLocalChanges(workspaceId)
    } finally {
      // The callback above has two exact ownership outcomes documented on its
      // contract: shared object or separately loaded projection. Deduplicate
      // only those callback-owned roots; never infer sharing from equal heads.
      releaseReviewDocuments([base, createdDocument, next], borrowed, transferred)
    }
  })
}

function releaseReviewDocuments(documents: Array<Automerge.Doc<WorkspaceDocumentV2> | undefined>,
  borrowed: Automerge.Doc<WorkspaceDocumentV2> | null, transferred: Automerge.Doc<WorkspaceDocumentV2> | undefined) {
  for (const doc of new Set(documents)) {
    if (doc && doc !== borrowed && doc !== transferred) Automerge.free(doc)
  }
}

function reviewEvidence({ bytes, decisions, dismissedHashes, resolvedReviews }:
  NonNullable<Awaited<ReturnType<WorkspaceStorage["loadCausalEvidence"]>>>) {
  return { bytes, decisions, dismissedHashes, resolvedReviews }
}

function ensureContentWrite(role: WorkspaceRole): void {
  if (role === "visitor") assertWorkspaceCapability(role, "content.write")
}
