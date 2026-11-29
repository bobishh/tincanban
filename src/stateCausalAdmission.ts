import type { Context } from "@opentelemetry/api"
import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { validateWorkspaceDoc } from "./domain/model"
import { sha256Base64Url } from "./domain/identityCrypto"
import { exportDocumentAuthorizationBundle, evaluateIncomingWorkspaceAdmission, importIncomingWorkspaceHistory, recoverStoredWorkspaceAdmission, localWorkspaceAdmissionAuthority, storedWorkspaceAdmissionIsCurrent, workspaceAuthorityIsInvalid } from "./sync/changeAuthorization"
import { admissionPolicy, WorkspaceAdmissionFrontierUnavailable } from "./sync/workspaceAdmissionCheckpoint"
import { mergeAuthorizationRecords, type WorkspaceChangeAuthorization } from "./sync/workspaceChangeProofStore"
import type { LocalProfile } from "./domain/identity"
import { defaultStorage, type WorkspaceTransactionContext } from "./storage"
import type { LoadedWorkspaceDocument } from "./storageTransactionAccess"
import { stateRuntime } from "./stateContext"
import { meshTrace } from "./sync/meshTrace"
import { diagnoseStartupStep } from "./sync/startupDiagnostics"
import { retainedWorkspaceDeltaBase, reusableDeltaAdmission } from "./stateDeltaAdmission"
import { matchesWorkspaceAdmissionAuthority } from "./sync/authorityFingerprint"
import type { WorkspaceDeltaFrontier } from "./workspaceDeltaJournal"
import { migrateOwnedWorkspace } from "./stateWorkspaceMigration"
import { commitVerifiedWorkspaceMigration } from "./stateLocalChangePersistence"

export async function waitForWorkspaceAdmission(workspaceId: string): Promise<void> {
  await stateRuntime.workspaceAdmissionChecks.get(workspaceId)
}

/** Keep writes fenced until the newest check for a workspace completes. */
export function trackWorkspaceAdmission(workspaceId: string, checking: Promise<void>): Promise<void> {
  stateRuntime.workspaceAdmissionChecks.set(workspaceId, checking)
  void checking.then(() => {
    if (stateRuntime.workspaceAdmissionChecks.get(workspaceId) === checking) {
      stateRuntime.workspaceAdmissionChecks.delete(workspaceId)
    }
  }, () => {})
  return checking
}

/** Establish the checkpoint atomically with the first committed workspace snapshot. */
export async function initialWorkspaceAdmission(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  records: WorkspaceChangeAuthorization[]) {
  const bundle = await exportDocumentAuthorizationBundle(doc, profile)
  bundle.records = mergeAuthorizationRecords(bundle.records, records)
  const admitted = await importIncomingWorkspaceHistory(doc, bundle)
  if (admitted.pendingHashes.length || admitted.quarantinedHashes.length ||
      admitted.authorizedHeads.sort().join() !== Automerge.getHeads(doc).sort().join()) {
    throw new Error("Workspace genesis was not fully admitted")
  }
  return { bytes: admitted.rawBytes, decisions: admitted.decisions, authorizationEvidence: admitted.authorizationEvidence,
    admissionCheckpoint: admitted.admissionCheckpoint }
}

export async function reclassifyStoredWorkspace(workspaceId: string, storage = defaultStorage, diagnosticContext?: Context): Promise<{
  doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
  changed: boolean
}> {
  const startedAt = performance.now()
  let stage = "waiting-for-lock"
  meshTrace("workspace.reclassify.started", { workspaceId })
  const phase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
    stage = name
    const phaseStartedAt = performance.now()
    const result = await diagnoseStartupStep(`reclassify-${name}`, operation, { workspaceId }, diagnosticContext)
    meshTrace("workspace.reclassify.phase", { workspaceId, stage: name, phase: name,
      elapsedMs: Math.round(performance.now() - phaseStartedAt) })
    return result
  }
  return storage.withWorkspaceTransaction(workspaceId, async transaction => {
    const loaded = await phase("load-document", () => transaction.loadWorkspaceDoc())
    if (!loaded) return { doc: undefined, changed: false }
    let retained = false
    try {
      const result = await reclassifyLoadedWorkspace(workspaceId, storage, loaded, transaction, phase, commitPhase => {
        stage = `commit-${commitPhase}`
        meshTrace("workspace.commit.phase", { workspaceId, phase: commitPhase,
          elapsedMs: Math.round(performance.now() - startedAt) })
      })
      retained = result.doc === loaded.doc
      return result
    } finally { if (!retained) Automerge.free(loaded.doc) }
  }).then(result => {
    meshTrace("workspace.reclassify.completed", { workspaceId, changed: result.changed,
      elapsedMs: Math.round(performance.now() - startedAt) })
    return result
  }).catch(error => {
    meshTrace("workspace.reclassify.failed", { workspaceId, stage,
      elapsedMs: Math.round(performance.now() - startedAt),
      reason: error instanceof Error ? error.message : String(error) }, "warn")
    throw error
  })
}

type AdmissionPhase = <T>(name: string, operation: () => Promise<T>) => Promise<T>

async function reclassifyLoadedWorkspace(workspaceId: string, storage: typeof defaultStorage, loaded: LoadedWorkspaceDocument,
  transaction: WorkspaceTransactionContext, phase: AdmissionPhase, onCommitPhase: (name: string) => void) {
  if (await matchesStartupAdmission(loaded, transaction.capturedRevision,
    () => phase("startup-admission", () => startupAuthorityHash(loaded.doc)))) {
    await restoreSavedFrontier(storage, loaded, transaction)
    return { doc: loaded.doc, changed: false }
  }
  const receivedBasis = await phase("load-history-basis", () => transaction.getVerifiedReceivedHistoryBaseline())
  // Keep the last admitted projection available if its local authority record
  // is malformed. Raw causal bytes may contain unreviewed changes, so this
  // branch must neither replay them nor persist a new classification.
  if (await phase("validate-authority", () => workspaceAuthorityIsInvalid(workspaceId))) {
    return { doc: loaded.doc, changed: false }
  }
  const frontier = await phase("reuse-projection", () => reusableDeltaAdmission(loaded.doc, transaction,
    stateRuntime.currentProfile ?? undefined))
  if (frontier) {
    meshTrace("workspace.reclassify.reused", { workspaceId })
    await rememberStartupAdmission(storage, loaded.doc, false, frontier, transaction.capturedRevision)
    return { doc: loaded.doc, changed: false }
  }
  const evidence = await phase("load-evidence", () => transaction.loadCausalEvidence())
  const authorization = await phase("export-authorization", () => exportDocumentAuthorizationBundle(loaded.doc, stateRuntime.currentProfile ?? undefined))
  if (evidence && await phase("reuse-projection", () => storedWorkspaceAdmissionIsCurrent(loaded.doc, evidence, authorization,
    undefined, receivedBasis))) {
    meshTrace("workspace.reclassify.reused", { workspaceId })
    await rememberStartupAdmission(storage, loaded.doc, evidence.decisions.some(decision => decision.status.type !== "admitted"))
    return { doc: loaded.doc, changed: false }
  }
  return admitStoredWorkspaceHistory(storage, loaded, transaction, phase, onCommitPhase, receivedBasis, evidence, authorization)
}

async function admitStoredWorkspaceHistory(storage: typeof defaultStorage, loaded: LoadedWorkspaceDocument,
  transaction: WorkspaceTransactionContext, phase: AdmissionPhase, onCommitPhase: (name: string) => void,
  receivedBasis: Awaited<ReturnType<WorkspaceTransactionContext["getVerifiedReceivedHistoryBaseline"]>>,
  evidence: Awaited<ReturnType<WorkspaceTransactionContext["loadCausalEvidence"]>>,
  authorization: Awaited<ReturnType<typeof exportDocumentAuthorizationBundle>>) {
  let raw: Automerge.Doc<WorkspaceDocumentV2> | undefined
  let projection: Automerge.Doc<WorkspaceDocumentV2> | undefined
  let returnedProjection = false
  try {
    const rawBytes = evidence ? new Uint8Array(evidence.bytes) : Automerge.save(loaded.doc)
    const rawDocument = Automerge.load<WorkspaceDocumentV2>(rawBytes)
    raw = rawDocument
    const records = (evidence?.authorizationEvidence ?? []) as WorkspaceChangeAuthorization[]
    const base = evidence?.admissionCheckpoint?.incremental
      ? await retainedWorkspaceDeltaBase(loaded.doc, transaction,
        (await localWorkspaceAdmissionAuthority(loaded.doc, stateRuntime.currentProfile ?? undefined)).credentialFingerprint)
      : undefined
    const admission = await phase("admit-tail", () => evaluateIncomingWorkspaceAdmission(rawDocument, rawDocument, authorization,
      records, receivedBasis, evidence ?? undefined, base)).catch(error => {
        if (!(error instanceof WorkspaceAdmissionFrontierUnavailable)) throw error
        return phase("recover-admission", () => recoverStoredWorkspaceAdmission(rawDocument, authorization, records, receivedBasis))
      })
    projection = Automerge.load<WorkspaceDocumentV2>(admission.authorizedDocument)
    const migrated = await migrateOwnedWorkspace(projection, stateRuntime.currentProfile, (source, profile) =>
      phase("migrate-workspace", () => commitVerifiedWorkspaceMigration(source, profile, storage, transaction, {
        document: admission.authorizedDocument, heads: admission.authorizedHeads, decisions: admission.decisions,
        records: admission.verifiedAuthorizations, authorityIdentity: admission.authorityIdentity!,
        credentialFingerprint: admission.credentialFingerprint,
      })))
    if (migrated !== projection) {
      Automerge.free(projection)
      projection = migrated
      returnedProjection = true
      return { doc: migrated, changed: true }
    }
    assertAdmissionProjection(projection, loaded.doc.ownerPersonId)
    const result = await phase("commit", () => transaction.commitWorkspace(projection!, Automerge.save(projection!),
      admission.verifiedAuthorizations as WorkspaceChangeAuthorization[], undefined, {
        bytes: admission.rawBytes,
        decisions: admission.decisions,
        authorizationEvidence: admission.authorizationEvidence,
        admissionCheckpoint: admission.admissionCheckpoint,
      }, onCommitPhase))
    const documentChanged = !sameWorkspaceHeads(projection!, loaded.doc)
    await rememberStartupAdmission(storage, projection, admission.decisions.some(decision => decision.status.type !== "admitted"))
    returnedProjection = true
    return { doc: projection!, changed: documentChanged || result.proofChanged || result.causalChanged }
  } finally {
    if (raw) Automerge.free(raw)
    if (projection && !returnedProjection) Automerge.free(projection)
  }
}

function assertAdmissionProjection(doc: Automerge.Doc<WorkspaceDocumentV2>, ownerPersonId: string) {
  const validation = validateWorkspaceDoc(doc)
  if (!validation.ok) throw new Error(`Invalid authorized workspace projection: ${validation.error.message}`)
  if (doc.ownerPersonId !== ownerPersonId) throw new Error("Workspace ownership cannot change through reclassification.")
}

async function matchesStartupAdmission(loaded: LoadedWorkspaceDocument, capturedRevision: string | null,
  currentAuthorityHash: () => Promise<string | undefined>): Promise<boolean> {
  const saved = loaded.startupAdmission
  return saved?.policy === admissionPolicy() && saved.revision === capturedRevision &&
    typeof saved.authorityHash === "string" && saved.authorityHash === await currentAuthorityHash()
}

async function startupAuthorityHash(doc: Automerge.Doc<WorkspaceDocumentV2>, expectedFingerprint?: string): Promise<string | undefined> {
  const profile = stateRuntime.currentProfile
  try {
    const { fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile ?? undefined)
    if (expectedFingerprint !== undefined && !matchesWorkspaceAdmissionAuthority(expectedFingerprint, fingerprint)) return
    const hash = await sha256Base64Url(new TextEncoder().encode(JSON.stringify(
      [profile?.identity.personId, profile?.device.deviceId, fingerprint],
    )))
    if (profile === stateRuntime.currentProfile) return hash
  } catch { return undefined }
}

async function restoreSavedFrontier(storage: typeof defaultStorage, loaded: LoadedWorkspaceDocument, transaction: WorkspaceTransactionContext) {
  const frontier = transaction.capturedFrontier
  if (frontier?.invalidated) await rememberStartupAdmission(storage, loaded.doc,
    loaded.startupAdmission!.needsReview, frontier, transaction.capturedRevision)
}

async function rememberStartupAdmission(storage: typeof defaultStorage, doc: Automerge.Doc<WorkspaceDocumentV2>, needsReview: boolean,
  frontier?: WorkspaceDeltaFrontier, capturedRevision?: string | null) {
  const restored = frontier?.invalidated ? frontier : undefined
  try {
    const revision = restored ? capturedRevision : await storage.readWorkspaceRevision(doc.id)
    const authorityHash = revision && await startupAuthorityHash(doc, restored?.authorityFingerprint)
    if (!authorityHash || !revision) return
    await storage.rememberStartupAdmission(doc.id, revision, {
      policy: admissionPolicy(), authorityHash, heads: Automerge.getHeads(doc).sort(), needsReview,
    }, restored)
  } catch {
    meshTrace("workspace.reclassify.startup-admission-cache-failed", { workspaceId: doc.id }, "warn")
  }
}

export function sameWorkspaceHeads(left: Automerge.Doc<WorkspaceDocumentV2>, right: Automerge.Doc<WorkspaceDocumentV2>): boolean {
  return Automerge.getHeads(left).sort().join() === Automerge.getHeads(right).sort().join()
}
