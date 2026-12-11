import * as Automerge from "@automerge/automerge/slim"
import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { bindIncomingPacketDeltaBasis } from "../stateIncomingPacketCache"
import { WorkspaceIdentityStorage } from "../storage"
import { WorkspaceRevisionConflict, type WorkspaceRevisionBasis } from "../storageCommitSupport"
import { readWorkspaceBasisSnapshot } from "../storageJournal"
import type { WorkspaceTransactionContext } from "../storageTransactionAccess"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"
import { createDeltaBasis, createDeltaWorkspaceDocument, type WorkspaceDeltaFrontier } from "../workspaceDeltaJournal"
import { matchesWorkspaceAdmissionAuthority } from "./authorityFingerprint"
import { localWorkspaceAdmissionAuthority, storedWorkspaceAdmissionIsCurrent, storedWorkspaceAdmissionSourceIsCurrent } from "./changeAuthorization"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { admissionPolicy, hasOnlyStoredAdmissionProofs } from "./workspaceAdmissionCheckpoint"
import { retainedAdmissionBase } from "./workspaceAdmissionReuse"
import { basisRecords, mergeAuthorizationRecords } from "./workspaceChangeProofStore"
import { requestWorkspaceCommitGuard } from "./workspaceCommitGuard"

type Document = Automerge.Doc<WorkspaceDocumentV2>
type AdmissionProfile = Pick<LocalProfile, "identity" | "certificate">
type AdmissionHistory = Pick<WorkspaceTransactionContext, "getVerifiedReceivedHistoryBaseline" | "readWorkspaceBasisSnapshot" | "readDeltaWorkspace" | "listChanges">
type ReadDeltaWorkspace = WorkspaceTransactionContext["readDeltaWorkspace"]
type SavedDeltaWorkspace = NonNullable<Awaited<ReturnType<ReadDeltaWorkspace>>>

export type StoredDeltaAdmissionRequest = { kind: "stored-delta-admission"; workspaceId: string; basis: WorkspaceRevisionBasis;
  heads?: string[]; profile?: AdmissionProfile; knownBasis: boolean; repair: boolean; guard: MessagePort }
export type StoredRetainedDeltaBaseRequest = { kind: "stored-retained-delta-base"; workspaceId: string; revision: string | null;
  frontier: WorkspaceDeltaFrontier | null; heads: string[]; credentialFingerprint: string }
export type StoredDeltaAdmissionResult = WorkspaceDeltaFrontier | null

export async function checkStoredDeltaAdmission(request: StoredDeltaAdmissionRequest): Promise<StoredDeltaAdmissionResult> {
  const { workspaceId, basis } = request
  const storage = new DeltaAdmissionStorage(request.profile?.identity.personId)
  let received: WasmVerifiedReceivedHistoryBaseline | undefined
  try {
    await assertDeltaBasis(storage, workspaceId, basis)
    received = await openDeltaHistoryBasis(storage, request)
    const loaded = await storage.loadWorkspaceDoc(workspaceId)
    if (!loaded) return null
    try { return await checkLoadedDeltaAdmission(storage, request, loaded.doc, received) }
    finally { Automerge.free(loaded.doc) }
  } finally {
    request.guard.close()
    storage.invalidateWorkspaceCache(workspaceId)
    received?.free()
  }
}

async function openDeltaHistoryBasis(storage: DeltaAdmissionStorage, { workspaceId, basis, profile }: StoredDeltaAdmissionRequest) {
  if (!basis.baselineId) return undefined
  if (!profile) throw new WorkspaceBoundaryPendingError()
  const received = await reverifyActiveHistoryForWorkspace(workspaceId, profile.identity.personId, () => {})
  try {
    if (!received || receivedHistoryBasisIdentity(received)?.baselineId !== basis.baselineId) throw new WorkspaceBoundaryPendingError()
    await storage.acceptVerifiedReceivedHistoryBaseline(received, () => {})
    return received
  } catch (error) { received?.free(); throw error }
}

async function assertDeltaBasis(storage: DeltaAdmissionStorage, workspaceId: string, basis: WorkspaceRevisionBasis) {
  if ((await storage.readWorkspaceRevision(workspaceId) ?? null) !== basis.revision ||
      canonicalizeJson(await storage.readDeltaFrontier(workspaceId) ?? null) !== canonicalizeJson(basis.frontier)) {
    throw new WorkspaceRevisionConflict()
  }
}

async function checkLoadedDeltaAdmission(storage: DeltaAdmissionStorage, request: StoredDeltaAdmissionRequest,
  doc: Document, received?: WasmVerifiedReceivedHistoryBaseline): Promise<StoredDeltaAdmissionResult> {
  const { workspaceId, basis, heads, profile, repair, knownBasis, guard } = request
  if (doc.id !== workspaceId || heads && Automerge.getHeads(doc).sort().join() !== heads.join()) throw new WorkspaceRevisionConflict()
  const history: AdmissionHistory = {
    getVerifiedReceivedHistoryBaseline: async () => received,
    readWorkspaceBasisSnapshot: () => readWorkspaceBasisSnapshot(workspaceId),
    readDeltaWorkspace: () => storage.readDeltaWorkspace(workspaceId),
    listChanges: () => storage.listChanges(workspaceId),
  }
  if (basis.frontier) {
    const frontier = await validateSavedDeltaAdmission(doc, history, basis.frontier, knownBasis, profile)
    await assertDeltaBasis(storage, workspaceId, basis)
    return frontier ?? null
  }
  if (!repair) return null
  const prepared = await prepareDeltaBasis(doc, history, profile)
  if (!prepared) return null
  await storage.installPreparedDeltaBasis(basis.revision, prepared, doc, guard)
  bindIncomingPacketDeltaBasis(workspaceId, basis.revision, prepared.frontier)
  return prepared.frontier
}

export async function validateSavedDeltaAdmission(doc: Document, history: AdmissionHistory, frontier: WorkspaceDeltaFrontier,
  knownBasis: boolean, profile?: AdmissionProfile): Promise<WorkspaceDeltaFrontier | undefined> {
  if (frontier.policy !== admissionPolicy() || frontier.heads.join() !== Automerge.getHeads(doc).sort().join()) return
  const current = await localWorkspaceAdmissionAuthority(doc, profile)
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, current.fingerprint)) return
  const checked = await history.readDeltaWorkspace()
  if (!checked || canonicalizeJson(checked.frontier) !== canonicalizeJson(frontier)) return
  if (frontier.invalidated || frontier.authorityFingerprint !== current.fingerprint) {
    if (!await canRestoreDeltaAdmission(doc, history, checked, current.credentialFingerprint)) return
  } else if (!knownBasis) {
    const received = await history.getVerifiedReceivedHistoryBaseline()
    const basis = Automerge.view(doc, checked.frontier.basisHeads)
    if (basis.id !== doc.id) return
    const proofs = await basisRecords(doc.id)
    const evidence = checked.basis.causalEvidence!
    const bundle = { version: 1 as const, records: mergeAuthorizationRecords(proofs,
      evidence.authorizationEvidence as typeof proofs ?? []), authority: current.authority }
    if (!await storedWorkspaceAdmissionSourceIsCurrent(basis, checked.frontier.basisHeads, evidence, bundle, proofs, received)) return
  }
  if ((await localWorkspaceAdmissionAuthority(doc, profile)).fingerprint === current.fingerprint) return frontier
}

async function canRestoreDeltaAdmission(doc: Document, history: AdmissionHistory, { basis, deltas }: SavedDeltaWorkspace,
  credentialFingerprint: string): Promise<boolean> {
  if (basis.receivedHistory) return false
  const retained = await retainedAdmissionBase(basis.heads, basis.causalEvidence, credentialFingerprint)
  if (!retained) return false
  const changes = await history.listChanges()
  if (changes.some(change => !Automerge.hasHeads(doc, [change.changeHash]) ||
    Automerge.decodeChange(change.bytes).hash !== change.changeHash)) return false
  const checkedProofs = [...retained.records, ...deltas.flatMap(delta => delta.command.authorizations)]
  return hasOnlyStoredAdmissionProofs(await basisRecords(doc.id), checkedProofs)
}

export async function prepareDeltaBasis(doc: Document, history: AdmissionHistory, profile?: AdmissionProfile) {
  const received = await history.getVerifiedReceivedHistoryBaseline()
  const snapshot = await history.readWorkspaceBasisSnapshot()
  const evidence = snapshot?.causalEvidence
  if (!snapshot || !evidence?.admissionCheckpoint || evidence.admissionCheckpoint.incremental ||
    evidence.admissionCheckpoint.policy !== admissionPolicy() || evidence.decisions.some(decision => decision.status.type !== "admitted") ||
    snapshot.heads.join() !== Automerge.getHeads(doc).sort().join()) return
  const current = await localWorkspaceAdmissionAuthority(doc, profile)
  const proofs = await basisRecords(doc.id)
  const bundle = { version: 1 as const, records: mergeAuthorizationRecords(proofs,
    evidence.authorizationEvidence as typeof proofs ?? []), authority: current.authority }
  if (!await storedWorkspaceAdmissionIsCurrent(doc, evidence, bundle, proofs, received)) return
  const frontier = await createDeltaBasis(snapshot, current.fingerprint)
  if ((await localWorkspaceAdmissionAuthority(doc, profile)).fingerprint === current.fingerprint) return { snapshot, frontier, proofs }
}

export async function readStoredRetainedDeltaBase(request: StoredRetainedDeltaBaseRequest) {
  const { workspaceId, revision } = request
  const storage = new WorkspaceIdentityStorage()
  if ((await storage.readWorkspaceRevision(workspaceId) ?? null) !== revision) throw new WorkspaceRevisionConflict()
  const retained = await reassembleRetainedDeltaBase(request, () => storage.readDeltaWorkspace(workspaceId))
  if ((await storage.readWorkspaceRevision(workspaceId) ?? null) !== revision) throw new WorkspaceRevisionConflict()
  return retained
}

export async function reassembleRetainedDeltaBase({ heads, frontier, credentialFingerprint }: Omit<StoredRetainedDeltaBaseRequest, "kind" | "workspaceId" | "revision">,
  readDeltaWorkspace: ReadDeltaWorkspace) {
  const saved = await readDeltaWorkspace()
  if (!saved || saved.frontier.policy !== admissionPolicy() || saved.frontier.heads.join() !== heads.join() ||
      canonicalizeJson(saved.frontier) !== canonicalizeJson(frontier)) return
  const basis = await retainedAdmissionBase(saved.basis.heads, saved.basis.causalEvidence, credentialFingerprint)
  if (!basis) return
  const decisions = [...basis.decisions, ...saved.deltas.map(({ command }) => ({
    hash: command.receipt.changeHash, status: { type: "admitted" as const, role: command.role },
  }))]
  const records = mergeAuthorizationRecords(basis.records, saved.deltas.flatMap(delta => delta.command.authorizations))
  const document = saved.deltas.length ? materializeDeltaBasis(saved) : basis.document
  return { document, heads: saved.frontier.heads, decisions, records, authorityIdentity: basis.authorityIdentity, credentialFingerprint }
}

function materializeDeltaBasis(saved: SavedDeltaWorkspace) {
  const doc = createDeltaWorkspaceDocument(saved)
  try { return Automerge.save(doc) }
  finally { Automerge.free(doc) }
}

class DeltaAdmissionStorage extends WorkspaceIdentityStorage {
  async installPreparedDeltaBasis(revision: string | null, { snapshot, frontier, proofs }: NonNullable<Awaited<ReturnType<typeof prepareDeltaBasis>>>,
    doc: Document, guard: MessagePort) {
    await this.assertWorkspaceDataWritable(doc.id)
    await requestWorkspaceCommitGuard(guard, true)
    if (!await this.installDeltaBasis(snapshot, frontier, proofs, doc, revision, () => {}, crypto.randomUUID())) throw new WorkspaceRevisionConflict()
  }
}
