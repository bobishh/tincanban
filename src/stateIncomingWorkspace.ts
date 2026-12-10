import * as Automerge from "@automerge/automerge/slim"
import type { LocalProfile } from "./domain/identity"
import { assertWorkspaceCapability } from "./domain/permissions"
import { validateWorkspaceDoc, type WorkspaceDocumentV2 } from "./domain/model"
import { receivedHistoryBasisIdentity } from "./product-replica/receivedHistoryBasisIdentity"
import { stateRuntime } from "./stateContext"
import { recentIncomingPackets, type IncomingPacket } from "./stateIncomingPacketCache"
import { publishCommittedWorkspace, refreshAvailableWorkspaces, refreshCausalReview } from "./statePersistence"
import { addWorkspaceToPersonalRoot, requireProfile, switchWorkspace } from "./stateWorkspaceActions"
import { checkStorageFailureHook, defaultStorage, type WorkspaceStorage } from "./storage"
import { exportDocumentAuthorizationBundle, workspaceRole } from "./sync/changeAuthorization"
import type { IncomingWorkspaceCommitResult } from "./sync/workspaceIncomingCommit"
import { meshTrace } from "./sync/meshTrace"
import type { ReceivedWorkspaceCommit } from "./sync/workspaceSet"
import { PeerHistoryReceiveTicket, type ReceivedWorkspaceBasis } from "./sync/peerHistoryReceiveTicket"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError } from "./workspaceAvailability"
import { applyEditorUpdate } from "./stateEditorUpdate"
import { openWorkspaceEditor } from "./stateEditorOpening"
import { workspaceEditorHeads } from "./workspaceEditorDocument"

export async function mergeAuthorizedWorkspace(
  id: string,
  bytes: Uint8Array,
  authorization: unknown,
  storage = defaultStorage,
  receivedBasis?: ReceivedWorkspaceBasis,
  ensureCurrent?: () => Promise<void>,
): Promise<void> {
  const committed = await commitReceivedWorkspace(id, bytes, authorization, storage, receivedBasis, ensureCurrent)
  if (committed.phase === "unadmitted") throw committed.cause
}

export async function commitReceivedWorkspace(
  id: string,
  bytes: Uint8Array,
  authorization: unknown,
  storage = defaultStorage,
  receivedBasis?: ReceivedWorkspaceBasis,
  ensureCurrent?: () => Promise<void>,
): Promise<ReceivedWorkspaceCommit> {
  const pendingCheck = stateRuntime.workspaceAdmissionChecks.get(id)
  const packet = { bytes, authorization }
  const committed = typeof window === "undefined"
    ? await commitIncomingWorkspaceHeadless(id, packet, storage, receivedBasis, ensureCurrent)
    : await commitIncomingWorkspaceInBrowser(id, packet, storage, receivedBasis, ensureCurrent)
  if (committed.phase === "committed") {
    void pendingCheck?.catch(error => {
      if (error instanceof WorkspaceBoundaryPendingError && stateRuntime.workspaceAdmissionChecks.get(id) === pendingCheck) {
        stateRuntime.workspaceAdmissionChecks.delete(id)
      }
    })
  }
  return committed
}

function loadIncomingReuse() {
  return import("./stateIncomingReuse")
}

async function commitIncomingWorkspaceHeadless(id: string, packet: IncomingPacket, storage: WorkspaceStorage,
  receivedBasis?: ReceivedWorkspaceBasis, ensureCurrent?: () => Promise<void>): Promise<ReceivedWorkspaceCommit> {
  if (typeof window === "undefined") {
    if (receivedBasis instanceof PeerHistoryReceiveTicket) throw new WorkspaceBoundaryPendingError()
    const incoming = await loadIncomingReuse()
    const { persistPreparedIncomingWorkspace } = await import("./sync/workspaceIncomingCommit")
    const { prepareAuthorizedWorkspace } = await import("./sync/workspaceIncomingAdmission")
    const profile = stateRuntime.currentProfile ?? undefined
    return storage.withWorkspaceTransaction(id, async transaction => {
      if (!receivedBasis && await incoming.reuseIncomingPacket(id, packet, transaction, profile)) {
        await ensureCurrent?.()
        return { phase: "committed" }
      }
      const captured = incoming.copyIncomingPacket(packet.bytes, packet.authorization)
      let prepared
      try {
        prepared = await prepareAuthorizedWorkspace(id, captured.bytes, captured.authorization, transaction, receivedBasis, profile)
      } catch (cause) {
        if (cause instanceof WorkspaceDocumentRejectedError) throw cause
        return { phase: "unadmitted", cause }
      }
      await persistPreparedIncomingWorkspace(prepared, transaction, async () => { await ensureCurrent?.() }, async (result, transfer) => {
        const { doc, heads, hashes, credentialFingerprint, replay, priorRevision, publish } = result
        traceNewRemoteChanges(id, heads, hashes)
        await incoming.rememberIncomingPacket(captured, doc, storage, credentialFingerprint, profile, replay,
          transaction.capturedBaselineId, priorRevision).catch(() => undefined)
        if (publish) {
          if (stateRuntime.activeDoc?.id === id) transfer()
          await publishCommittedWorkspace(id, doc, storage)
        }
      }, profile)
      return { phase: "committed" }
    })
  }
  throw new Error("Headless workspace commit is unavailable in the window")
}

async function commitIncomingWorkspaceInBrowser(id: string, packet: IncomingPacket, storage: WorkspaceStorage,
  receivedBasis?: ReceivedWorkspaceBasis, ensureCurrent?: () => Promise<void>): Promise<ReceivedWorkspaceCommit> {
  const started = performance.now()
  const profile = stateRuntime.currentProfile
  const incoming = await loadIncomingReuse()
  if (!receivedBasis && recentIncomingPackets.has(id) && await storage.withWorkspaceTransaction(id,
    transaction => incoming.reuseIncomingPacket(id, packet, transaction, profile ?? undefined))) {
    await ensureCurrent?.()
    return { phase: "committed" }
  }
  const basis = receivedBasis && incomingWorkerBasis(id, receivedBasis, profile ?? undefined)
  const { commitIncomingWorkspaceInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  const captured = incoming.copyIncomingPacket(packet.bytes, packet.authorization)
  const result = await commitIncomingWorkspaceInWorker({ workspaceId: id, packet: captured, basis,
    profile: profile ? { identity: profile.identity, certificate: profile.certificate } : undefined }, async writing => {
    await ensureCurrent?.()
    if (stateRuntime.currentProfile !== profile) throw new Error("Identity changed during workspace admission")
    if (writing) checkStorageFailureHook()
    const active = stateRuntime.activeDoc
    return active?.id === id ? workspaceEditorHeads(active).sort() : null
  })
  if (result.phase === "unadmitted") return { phase: "unadmitted",
    cause: result.boundaryPending ? new WorkspaceBoundaryPendingError() : new Error(result.error) }
  if (stateRuntime.currentProfile === profile && (result.binding || result.projection)) {
    await storage.withWorkspaceTransaction(id, async transaction => {
      if (transaction.capturedRevision !== result.revision || stateRuntime.currentProfile !== profile) return
      if (result.binding) incoming.rememberIncomingPacketBinding(captured, result.binding)
      if (result.projection) await publishIncomingProjection(id, result.projection, storage)
    })
  }
  meshTrace("workspace.sync.profile", { workspaceId: id, elapsedMs: Math.round(performance.now() - started) })
  return { phase: "committed" }
}

type IncomingProjection = NonNullable<Extract<IncomingWorkspaceCommitResult, { phase: "committed" }>["projection"]>

async function publishIncomingProjection(id: string, projection: IncomingProjection, storage: WorkspaceStorage) {
  const active = stateRuntime.activeDoc
  const updated = active?.id === id && workspaceEditorHeads(active).sort().join() !== projection.heads.join()
    ? (projection.editor && applyEditorUpdate(active, projection.editor)) ?? await openWorkspaceEditor(id, storage)
    : undefined
  traceNewRemoteChanges(id, projection.heads, projection.hashes)
  const transferred = updated && stateRuntime.activeDoc === active
  try { await publishCommittedWorkspace(id, transferred ? updated.doc : undefined, storage, transferred ? updated.view : undefined) }
  finally { if (updated && !transferred && Automerge.isAutomerge(updated.doc)) Automerge.free(updated.doc) }
}

function traceNewRemoteChanges(id: string, heads: string[], hashes: string[]) {
  for (const hash of hashes.slice(-500)) {
    meshTrace("document.persisted", { workspaceId: id, recordId: hash, changeId: hash,
      phase: "remote", component: "automerge", heads })
  }
}

/**
 * Checks a received document and all of its signatures without writing a
 * snapshot, proof record, or mesh credential. Invitation flows use this to
 * reject the whole set before any durable state becomes visible.
 */
export async function validateAuthorizedWorkspace(id: string, bytes: Uint8Array, authorization: unknown,
  storage = defaultStorage, receivedBasis?: ReceivedWorkspaceBasis): Promise<void> {
  const profile = stateRuntime.currentProfile ?? undefined
  const { reuseIncomingPacket } = await loadIncomingReuse()
  if (typeof window === "undefined") {
    if (receivedBasis instanceof PeerHistoryReceiveTicket) throw new WorkspaceBoundaryPendingError()
    const { prepareAuthorizedWorkspace, releaseAdmissionDocuments } = await import("./sync/workspaceIncomingAdmission")
    await storage.withWorkspaceTransaction(id, async transaction => {
      if (!receivedBasis && await reuseIncomingPacket(id, { bytes, authorization }, transaction, profile)) return
      const prepared = await prepareAuthorizedWorkspace(id, bytes, authorization, transaction, receivedBasis, profile)
      releaseAdmissionDocuments(prepared.remote, prepared.local)
    })
    return
  }
  if (!receivedBasis && recentIncomingPackets.has(id) && await storage.withWorkspaceTransaction(id,
    transaction => reuseIncomingPacket(id, { bytes, authorization }, transaction, profile))) return
  const { preflightIncomingWorkspaceInWorker } = await import("./sync/workspaceDocumentWorkerClient")
  const basis = receivedBasis && incomingWorkerBasis(id, receivedBasis, profile)
  await preflightIncomingWorkspaceInWorker(id, bytes, authorization,
    profile && { identity: profile.identity, certificate: profile.certificate }, basis)
  if (stateRuntime.currentProfile !== (profile ?? null)) throw new Error("Identity changed during workspace validation")
}

function incomingWorkerBasis(workspaceId: string, received: ReceivedWorkspaceBasis, profile?: LocalProfile) {
  if (!profile) throw new WorkspaceBoundaryPendingError()
  if (received instanceof PeerHistoryReceiveTicket) return received.coordinates(workspaceId, profile.identity.personId)
  const identity = receivedHistoryBasisIdentity(received)
  if (typeof identity?.baselineId !== "string" || typeof identity.genesisHash !== "string") throw new WorkspaceBoundaryPendingError()
  const { baselineId, genesisHash } = identity
  return { baselineId, genesisHash, personId: profile.identity.personId }
}

export async function importWorkspaceDocument(
  doc: Automerge.Doc<WorkspaceDocumentV2>,
  storage = defaultStorage,
): Promise<void> {
  if (typeof window === "undefined") {
    const validation = validateWorkspaceDoc(doc)
    if (!validation.ok) throw new WorkspaceDocumentRejectedError(validation.error)
    const profile = await requireProfile()
    const existing = (await storage.loadWorkspaceDoc(doc.id))?.doc
    if (existing) {
      try {
        assertWorkspaceCapability(await workspaceRole(existing, profile), "workspace.import")
        if (existing.ownerPersonId !== doc.ownerPersonId) throw new Error("Workspace ownership cannot change through import.")
      } finally { Automerge.free(existing) }
      const authorization = await exportDocumentAuthorizationBundle(doc, profile)
      await mergeAuthorizedWorkspace(doc.id, Automerge.save(doc), authorization, storage)
    } else {
      if (doc.ownerPersonId !== profile.identity.personId) throw new Error("Only the workspace owner can import a new workspace")
      await storage.withWorkspaceTransaction(doc.id, async transaction => {
        const current = await transaction.loadWorkspaceDoc()
        if (current) {
          Automerge.free(current.doc)
          throw new Error("Workspace already exists; import must be admitted against its current state.")
        }
        await transaction.commitWorkspace(doc, Automerge.save(doc), [])
      })
    }
    await addWorkspaceToPersonalRoot(doc.id, "import", storage)
    await switchWorkspace(doc.id, storage)
    await refreshCausalReview(storage, doc.id)
    await refreshAvailableWorkspaces(storage)
    stateRuntime.storageChannel?.postMessage({ type: "workspace-persisted", workspaceId: doc.id })
    return
  }
  throw new Error("Use a workspace bundle to import a board in the browser")
}
