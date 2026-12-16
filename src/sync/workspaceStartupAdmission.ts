import type { Context } from "@opentelemetry/api"
import * as Automerge from "@automerge/automerge/slim"
import { validateWorkspaceDoc, type WorkspaceDocumentV2 } from "../domain/model"
import { sha256Base64Url } from "../domain/identityCrypto"
import type { LocalProfile } from "../domain/identity"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { exportDocumentAuthorizationBundle, recoverStoredWorkspaceAdmission, localWorkspaceAdmissionAuthority,
  storedWorkspaceAdmissionIsCurrent, workspaceAuthorityIsInvalid } from "./changeAuthorization"
import { admissionPolicy } from "./workspaceAdmissionCheckpoint"
import type { WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"
import { WorkspaceIdentityStorage, type WorkspaceStorage, type WorkspaceTransactionContext } from "../storage"
import type { LoadedWorkspaceDocument } from "../storageTransactionAccess"
import type { StoredCausalEvidence, WorkspaceEngineCheckpoint } from "../storageJournal"
import type { WorkspaceCommitCommand, WorkspaceRevisionBasis } from "../storageCommitSupport"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import { meshTrace } from "./meshTrace"
import { diagnoseStartupStep } from "./startupDiagnostics"
import { readDiagnosticTraceparent } from "./diagnosticTraceContext"
import { retainedWorkspaceDeltaBase, reusableDeltaAdmission } from "../stateDeltaAdmission"
import { matchesWorkspaceAdmissionAuthority } from "./authorityFingerprint"
import type { WorkspaceDeltaFrontier } from "../workspaceDeltaJournal"
import { migrateOwnedWorkspace } from "../stateWorkspaceMigration"
import { commitVerifiedWorkspaceMigration } from "../stateLocalChangePersistence"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { requestWorkspaceCommitGuard } from "./workspaceCommitGuard"
import { createWorkspaceEditorUpdate, type WorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"

export type WorkspaceReclassificationRequest = { kind: "stored-workspace-reclassification"; workspaceId: string;
  profile: LocalProfile | null; editorHeads?: string[]; diagnostics: boolean; traceparent?: string; guard: MessagePort;
  initializeEngine?: boolean }
export type WorkspaceReclassificationResult = { present: boolean; changed: boolean; revision?: string;
  heads?: string[]; projection?: WorkspaceEditorUpdate }

export async function reclassifyWorkspaceInStorage(request: WorkspaceReclassificationRequest): Promise<WorkspaceReclassificationResult> {
  const { workspaceId, profile, editorHeads, diagnostics, traceparent, guard } = request
  const storage = new ReclassificationStorage(workspaceId, profile?.identity.personId, guard)
  try {
    const result = await reclassifyNativeWorkspace(workspaceId, storage, profile, {
      diagnostics, context: readDiagnosticTraceparent(traceparent), beforeMigration: () => storage.beginMigration(),
      initializeEngine: request.initializeEngine,
    })
    if (!result.doc) return { present: false, changed: false }
    try { return { present: true, revision: result.revision, changed: result.changed,
      heads: Automerge.getHeads(result.doc).sort(),
      projection: editorHeads && createWorkspaceEditorUpdate(result.doc, result.revision, editorHeads) } }
    finally { Automerge.free(result.doc) }
  } finally { guard.close(); storage.release() }
}

class ReclassificationStorage extends WorkspaceIdentityStorage {
  private received?: WasmVerifiedReceivedHistoryBaseline
  private signingMigration = false

  constructor(private readonly workspaceId: string, private readonly owner: string | undefined, private readonly guard: MessagePort) {
    super(owner)
  }

  async openHistoryProof(baselineId: string | null) {
    if (!baselineId) return
    if (!this.owner) throw new WorkspaceBoundaryPendingError()
    this.received = await reverifyActiveHistoryForWorkspace(this.workspaceId, this.owner, () => {}) ?? undefined
    if (!this.received || receivedHistoryBasisIdentity(this.received)?.baselineId !== baselineId) throw new WorkspaceBoundaryPendingError()
    await this.acceptVerifiedReceivedHistoryBaseline(this.received, () => {})
  }

  async beginMigration() {
    await requestWorkspaceCommitGuard(this.guard, false, "workspace-changes")
    this.signingMigration = true
  }

  release() {
    this.invalidateWorkspaceCache(this.workspaceId)
    this.received?.free()
  }

  protected override async installDeltaBasis(...args: Parameters<WorkspaceIdentityStorage["installDeltaBasis"]>) {
    await requestWorkspaceCommitGuard(this.guard, true)
    return super.installDeltaBasis(...args)
  }

  protected override commitWorkspaceAtRevision(workspaceId: string, doc: Automerge.Doc<WorkspaceDocumentV2>, bytes: Uint8Array,
    proofs: WorkspaceChangeAuthorization[], command: WorkspaceCommitCommand | undefined, evidence: StoredCausalEvidence | undefined,
    onPhase: ((phase: string) => void) | undefined, basis: WorkspaceRevisionBasis, compact: string[], ensureCurrent: () => void,
    beforeWrite?: () => Promise<void>, workspaceEngine?: WorkspaceEngineCheckpoint) {
    return super.commitWorkspaceAtRevision(workspaceId, doc, bytes, proofs, command, evidence, onPhase, basis, compact, ensureCurrent,
      async () => {
        await beforeWrite?.()
        await requestWorkspaceCommitGuard(this.guard, true, this.signingMigration ? "workspace-changes" : undefined)
      }, workspaceEngine)
  }
}

export async function reclassifyNativeWorkspace(workspaceId: string, storage: WorkspaceStorage, profile: LocalProfile | null,
  options: { diagnostics: boolean; context?: Context; beforeMigration?: () => Promise<void>; initializeEngine?: boolean }): Promise<{
  doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
  changed: boolean
  revision?: string
}> {
  const startedAt = performance.now()
  let stage = "waiting-for-lock"
  meshTrace("workspace.reclassify.started", { workspaceId })
  const phase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
    stage = name
    const phaseStartedAt = performance.now()
    const result = options.diagnostics ? await diagnoseStartupStep(`reclassify-${name}`, operation, { workspaceId }, options.context) : await operation()
    meshTrace("workspace.reclassify.phase", { workspaceId, stage: name, phase: name,
      elapsedMs: Math.round(performance.now() - phaseStartedAt) })
    return result
  }
  return storage.withWorkspaceTransaction(workspaceId, async transaction => {
    if (storage instanceof ReclassificationStorage) await storage.openHistoryProof(transaction.capturedBaselineId)
    const loaded = await phase("load-document", () => transaction.loadWorkspaceDoc())
    if (!loaded) return { doc: undefined, changed: false }
    let retained = false
    try {
      const result = await reclassifyLoadedWorkspace(workspaceId, storage, loaded, transaction, phase, profile, options, commitPhase => {
        stage = `commit-${commitPhase}`
        meshTrace("workspace.commit.phase", { workspaceId, phase: commitPhase,
          elapsedMs: Math.round(performance.now() - startedAt) })
      })
      const revision = await storage.readWorkspaceRevision(workspaceId)
      retained = result.doc === loaded.doc
      return { ...result, revision }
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

async function reclassifyLoadedWorkspace(workspaceId: string, storage: WorkspaceStorage, loaded: LoadedWorkspaceDocument,
  transaction: WorkspaceTransactionContext, phase: AdmissionPhase, profile: LocalProfile | null,
  options: { beforeMigration?: () => Promise<void>; initializeEngine?: boolean }, onCommitPhase: (name: string) => void) {
  const engine = await transaction.readEngineCheckpoint()
  if (options.initializeEngine && profile && !engine) {
    await phase("initialize-engine", () => initializeLegacyEngine(loaded, transaction, phase, profile))
    return { doc: loaded.doc, changed: false }
  }
  if (engine) {
    if (!profile || await workspaceAuthorityIsInvalid(workspaceId)) return { doc: loaded.doc, changed: false }
    const refreshed = await phase("engine-authority", async () => {
      const { refreshWorkspaceEngineAuthority } = await import("./workspaceEngineJournal")
      return refreshWorkspaceEngineAuthority(loaded.doc, profile, engine)
    })
    if (!refreshed) return { doc: loaded.doc, changed: false }
    const doc = Automerge.load<WorkspaceDocumentV2>(refreshed.document)
    try {
      const heads = Automerge.getHeads(doc).sort()
      const changed = heads.join() !== loaded.heads.slice().sort().join()
      const evidence = changed ? await reclassifyJournalReview(loaded, transaction, phase, profile, heads) : undefined
      await phase("commit-engine-authority", () => transaction.commitWorkspace(doc, refreshed.document, [], undefined,
        evidence, onCommitPhase, undefined, undefined, refreshed.checkpoint))
      return { doc, changed }
    } catch (error) {
      Automerge.free(doc)
      throw error
    }
  }
  if (await matchesStartupAdmission(loaded, transaction.capturedRevision,
    () => phase("startup-admission", () => startupAuthorityHash(loaded.doc, profile)))) {
    await restoreSavedFrontier(storage, loaded, transaction, profile)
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
    profile ?? undefined))
  if (frontier) {
    meshTrace("workspace.reclassify.reused", { workspaceId })
    await rememberStartupAdmission(storage, loaded.doc, profile, false, frontier, transaction.capturedRevision)
    return { doc: loaded.doc, changed: false }
  }
  const evidence = await phase("load-evidence", () => transaction.loadCausalEvidence())
  const authorization = await phase("export-authorization", () => exportDocumentAuthorizationBundle(loaded.doc, profile ?? undefined))
  if (evidence && await phase("reuse-projection", () => storedWorkspaceAdmissionIsCurrent(loaded.doc, evidence, authorization,
    undefined, receivedBasis))) {
    meshTrace("workspace.reclassify.reused", { workspaceId })
    await rememberStartupAdmission(storage, loaded.doc, profile, evidence.decisions.some(decision => decision.status.type !== "admitted"))
    return { doc: loaded.doc, changed: false }
  }
  return reclassifyStoredHistory(storage, loaded, transaction, phase, profile, options.beforeMigration, onCommitPhase, receivedBasis, evidence, authorization)
}

async function initializeLegacyEngine(loaded: LoadedWorkspaceDocument, transaction: WorkspaceTransactionContext,
  phase: AdmissionPhase, profile: LocalProfile) {
  if (await workspaceAuthorityIsInvalid(loaded.doc.id)) throw new WorkspaceBoundaryPendingError()
  const [basis, evidence, authorization] = await Promise.all([transaction.getVerifiedReceivedHistoryBaseline(),
    transaction.loadCausalEvidence(), exportDocumentAuthorizationBundle(loaded.doc, profile)])
  const admission = await admitStoredWorkspaceHistory(loaded, transaction, phase, profile, basis, evidence, authorization)
  const heads = loaded.heads.slice().sort().join()
  if (heads !== admission.authorizedHeads.slice().sort().join()) throw new WorkspaceBoundaryPendingError()
  const [{ receiveWorkspaceEngineBootstrap }, { readWorkspaceEngineDocument }] = await Promise.all([
    import("./workspaceEngineJournal"), import("./workspaceEngineCheckpoint"),
  ])
  const engine = await receiveWorkspaceEngineBootstrap(loaded.doc, admission.authorizedDocument, profile,
    admission.verifiedAuthorizations, undefined, basis ?? undefined)
  const verified = Automerge.load<WorkspaceDocumentV2>(readWorkspaceEngineDocument(engine))
  try {
    if (Automerge.getHeads(verified).sort().join() !== heads) throw new WorkspaceBoundaryPendingError()
  } finally { Automerge.free(verified) }
  await transaction.commitWorkspace(loaded.doc, admission.authorizedDocument, admission.verifiedAuthorizations, undefined, {
    ...evidence, bytes: admission.rawBytes, decisions: admission.decisions,
    authorizationEvidence: admission.authorizationEvidence, admissionCheckpoint: admission.admissionCheckpoint,
  }, undefined, undefined, undefined, engine)
}

async function reclassifyJournalReview(loaded: LoadedWorkspaceDocument, transaction: WorkspaceTransactionContext,
  phase: AdmissionPhase, profile: LocalProfile, heads: string[]): Promise<StoredCausalEvidence> {
  const [basis, evidence, authorization] = await Promise.all([transaction.getVerifiedReceivedHistoryBaseline(),
    transaction.loadCausalEvidence(), exportDocumentAuthorizationBundle(loaded.doc, profile)])
  const admission = await admitStoredWorkspaceHistory(loaded, transaction, phase, profile, basis, evidence, authorization)
  if (heads.join() !== admission.authorizedHeads.slice().sort().join()) {
    throw new Error("Workspace review evidence does not cover the admitted journal projection")
  }
  return { bytes: admission.rawBytes, decisions: admission.decisions, authorizationEvidence: admission.authorizationEvidence,
    admissionCheckpoint: admission.admissionCheckpoint, dismissedHashes: evidence?.dismissedHashes, resolvedReviews: evidence?.resolvedReviews }
}

async function admitStoredWorkspaceHistory(loaded: LoadedWorkspaceDocument,
  transaction: WorkspaceTransactionContext, phase: AdmissionPhase, profile: LocalProfile | null,
  receivedBasis: Awaited<ReturnType<WorkspaceTransactionContext["getVerifiedReceivedHistoryBaseline"]>>,
  evidence: Awaited<ReturnType<WorkspaceTransactionContext["loadCausalEvidence"]>>,
  authorization: Awaited<ReturnType<typeof exportDocumentAuthorizationBundle>>) {
  const rawBytes = evidence?.bytes ?? Automerge.save(loaded.doc)
  const records = (evidence?.authorizationEvidence ?? []) as WorkspaceChangeAuthorization[]
  const base = evidence?.admissionCheckpoint?.incremental
    ? await retainedWorkspaceDeltaBase(loaded.doc, transaction,
      (await localWorkspaceAdmissionAuthority(loaded.doc, profile ?? undefined)).credentialFingerprint)
    : undefined
  return phase("admit-stored-history", () => recoverStoredWorkspaceAdmission(loaded.doc.id, rawBytes, authorization,
    records, receivedBasis, evidence ?? undefined, base))
}

async function reclassifyStoredHistory(storage: WorkspaceStorage, loaded: LoadedWorkspaceDocument,
  transaction: WorkspaceTransactionContext, phase: AdmissionPhase, profile: LocalProfile | null,
  beforeMigration: (() => Promise<void>) | undefined, onCommitPhase: (name: string) => void,
  receivedBasis: Awaited<ReturnType<WorkspaceTransactionContext["getVerifiedReceivedHistoryBaseline"]>>,
  evidence: Awaited<ReturnType<WorkspaceTransactionContext["loadCausalEvidence"]>>,
  authorization: Awaited<ReturnType<typeof exportDocumentAuthorizationBundle>>) {
  const admission = await admitStoredWorkspaceHistory(loaded, transaction, phase, profile, receivedBasis, evidence, authorization)
  const sameProjection = loaded.heads.join() === [...admission.authorizedHeads].sort().join()
  const projection = sameProjection ? loaded.doc : Automerge.load<WorkspaceDocumentV2>(admission.authorizedDocument)
  let returnedProjection = false
  try {
    const migrated = await migrateOwnedWorkspace(projection, profile, (source, signer) =>
      phase("migrate-workspace", async () => {
        await beforeMigration?.()
        return commitVerifiedWorkspaceMigration(source, signer, transaction, {
          document: admission.authorizedDocument, heads: admission.authorizedHeads, decisions: admission.decisions,
          records: admission.verifiedAuthorizations, authorityIdentity: admission.authorityIdentity!,
          credentialFingerprint: admission.credentialFingerprint,
        })
      }))
    if (migrated !== projection) return { doc: migrated, changed: true }
    assertAdmissionProjection(projection, loaded.doc.ownerPersonId)
    const result = await phase("commit", () => transaction.commitWorkspace(projection, admission.authorizedDocument,
      admission.verifiedAuthorizations as WorkspaceChangeAuthorization[], undefined, {
        bytes: admission.rawBytes,
        decisions: admission.decisions,
        authorizationEvidence: admission.authorizationEvidence,
        admissionCheckpoint: admission.admissionCheckpoint,
      }, onCommitPhase))
    await rememberStartupAdmission(storage, projection, profile, admission.decisions.some(decision => decision.status.type !== "admitted"))
    returnedProjection = true
    return { doc: projection, changed: !sameProjection || result.proofChanged || result.causalChanged }
  } finally {
    if (!sameProjection && !returnedProjection) Automerge.free(projection)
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

async function startupAuthorityHash(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile | null,
  expectedFingerprint?: string): Promise<string | undefined> {
  try {
    const { fingerprint } = await localWorkspaceAdmissionAuthority(doc, profile ?? undefined)
    if (expectedFingerprint !== undefined && !matchesWorkspaceAdmissionAuthority(expectedFingerprint, fingerprint)) return
    return await sha256Base64Url(new TextEncoder().encode(JSON.stringify(
      [profile?.identity.personId, profile?.device.deviceId, fingerprint],
    )))
  } catch { return undefined }
}

async function restoreSavedFrontier(storage: WorkspaceStorage, loaded: LoadedWorkspaceDocument, transaction: WorkspaceTransactionContext, profile: LocalProfile | null) {
  const frontier = transaction.capturedFrontier
  if (frontier?.invalidated) await rememberStartupAdmission(storage, loaded.doc, profile,
    loaded.startupAdmission!.needsReview, frontier, transaction.capturedRevision)
}

async function rememberStartupAdmission(storage: WorkspaceStorage, doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile | null, needsReview: boolean,
  frontier?: WorkspaceDeltaFrontier, capturedRevision?: string | null) {
  const restored = frontier?.invalidated ? frontier : undefined
  try {
    const revision = restored ? capturedRevision : await storage.readWorkspaceRevision(doc.id)
    const authorityHash = revision && await startupAuthorityHash(doc, profile, restored?.authorityFingerprint)
    if (!authorityHash || !revision) return
    await storage.rememberStartupAdmission(doc.id, revision, {
      policy: admissionPolicy(), authorityHash, heads: Automerge.getHeads(doc).sort(), needsReview,
    }, restored)
  } catch {
    meshTrace("workspace.reclassify.startup-admission-cache-failed", { workspaceId: doc.id }, "warn")
  }
}
