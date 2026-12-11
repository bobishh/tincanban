import * as Automerge from "@automerge/automerge/slim"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import { hasEntityKind, validateWorkspaceDoc, type WorkspaceDocumentV2 } from "../domain/model"
import { planWorkspaceMigration } from "../domain/workspaceMigration"
import type { WorkspaceAdmissionBase, WorkspaceChangeAuthorization, WorkspaceWriteAuthorityEvidence } from "../product-replica"
import { admissionAuthorityIdentity } from "../product-replica/workspaceAdmission"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { hasUnresolvedCausalChanges } from "../stateCausalReviewMetadata"
import { retainedWorkspaceDeltaBase, reusableDeltaAdmission } from "../stateDeltaAdmission"
import { reuseIncomingPacket } from "../stateIncomingReuse"
import { fullyVerifiedIncomingInput, type VerifiedIncomingAdmission } from "../stateIncomingReuseEquality"
import { WorkspaceIdentityStorage, type WorkspaceStorage, type WorkspaceTransactionContext } from "../storage"
import type { StoredCausalEvidence } from "../storageJournal"
import type { WorkspaceDeltaFrontier } from "../workspaceDeltaJournal"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError } from "../workspaceAvailability"
import { durableAdmittedFrontierCredential, evaluateIncomingWorkspaceAdmission, evaluatePreparedWorkspaceAdmission,
  importIncomingWorkspaceHistory, localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import type { RemoteCausalSourceRequest } from "./workspaceCausalSource"
import { matchesWorkspaceAdmissionAuthority, packetMatchingVerifiedAuthority } from "./authorityFingerprint"
import { hasOnlyStoredAdmissionProofs } from "./workspaceAdmissionCheckpoint"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import { requestWorkspaceCommitGuard } from "./workspaceCommitGuard"

type AdmissionProfile = Pick<LocalProfile, "identity" | "certificate">

type WorkspaceAdmission = Awaited<ReturnType<typeof evaluateIncomingWorkspaceAdmission>>
export type IncomingWorkspacePreflight = { kind: "incoming-workspace-preflight"; workspaceId: string;
  packet: { bytes: Uint8Array; authorization: unknown }; profile?: AdmissionProfile; basis?: WorkerHistoryBasis; reuseGuard?: MessagePort }
export type PreparedWorkspace =
  | { phase: "ready"; remote: Automerge.Doc<WorkspaceDocumentV2>; local: Automerge.Doc<WorkspaceDocumentV2> | undefined;
      admission: WorkspaceAdmission; receivedBasis?: WasmVerifiedReceivedHistoryBaseline }
  | { phase: "unchanged"; remote: Automerge.Doc<WorkspaceDocumentV2>; local: Automerge.Doc<WorkspaceDocumentV2>;
      replay: VerifiedIncomingAdmission; credentialFingerprint: string; incremental?: boolean;
      receivedBasis?: WasmVerifiedReceivedHistoryBaseline }

export async function checkStoredIncomingWorkspace(request: IncomingWorkspacePreflight) {
  if (request.reuseGuard) return checkStoredIncomingPacketReuse(request, request.reuseGuard)
  await withStoredIncomingWorkspace(request, async prepared => {
    if (prepared) releaseAdmissionDocuments(prepared.remote, prepared.local)
  })
}

async function checkStoredIncomingPacketReuse({ workspaceId, packet, profile }: IncomingWorkspacePreflight, guard: MessagePort) {
  if (typeof window !== "undefined") throw new Error("Incoming workspace reuse requires a worker")
  let matched = false
  try {
    const storage = new WorkspaceIdentityStorage(profile?.identity.personId)
    await storage.withWorkspaceTransaction(workspaceId, async transaction => {
      const revision = transaction.capturedRevision
      matched = Boolean(revision) && await reuseIncomingPacket(workspaceId, packet, transaction, profile)
      if (matched && revision) await requestWorkspaceCommitGuard(guard, false, undefined, revision)
    })
  } catch (error) {
    // Let the commit path report storage and admission errors. Preserve guard rejection on a hit.
    if (matched) throw error
  } finally { guard.close() }
}

export async function withStoredIncomingWorkspace<T>(request: Omit<IncomingWorkspacePreflight, "kind">,
  operation: (prepared: PreparedWorkspace | null, storage: WorkspaceStorage, transaction: WorkspaceTransactionContext) => Promise<T>): Promise<T> {
  if (typeof window === "undefined") {
    const storage = new WorkspaceIdentityStorage(request.profile?.identity.personId)
    return storage.withWorkspaceTransaction(request.workspaceId, async transaction => {
      const basis = request.basis
      if (!basis && await reuseIncomingPacket(request.workspaceId, request.packet, transaction, request.profile)) {
        return operation(null, storage, transaction)
      }
      await verifyLocalReceivedHistory(storage, transaction, request.profile)
      const received = basis && (basis.peerReceiveId
        ? (await import("./peerHistoryReceiveWorkerOperation")).borrowPeerHistoryReceive(request.workspaceId, basis)
        : await (await import("./workspaceBasisAdmission")).openWorkerHistoryBasis(request.workspaceId, basis))
      try {
        const prepared = await prepareAuthorizedWorkspace(request.workspaceId, request.packet.bytes,
          request.packet.authorization, transaction, received, request.profile)
        return await operation(prepared, storage, transaction)
      } finally { if (!basis?.peerReceiveId) received?.free() }
    })
  }
  throw new Error("Incoming workspace history requires a worker")
}

async function verifyLocalReceivedHistory(storage: WorkspaceStorage, transaction: WorkspaceTransactionContext, profile?: AdmissionProfile) {
  if (!transaction.capturedBaselineId || !(await transaction.readWorkspaceBasisSnapshot())?.receivedHistory) return
  if (!profile) throw new WorkspaceBoundaryPendingError()
  const { reverifyActiveHistoryForWorkspace } = await import("./historyBaselineStartup")
  const candidate = await reverifyActiveHistoryForWorkspace(transaction.workspaceId, profile.identity.personId, () => {})
  try {
    if (!candidate || receivedHistoryBasisIdentity(candidate)?.baselineId !== transaction.capturedBaselineId) throw new WorkspaceBoundaryPendingError()
    await storage.acceptVerifiedReceivedHistoryBaseline(candidate, () => {})
  } catch (error) { candidate?.free(); throw error }
}

export async function prepareAuthorizedWorkspace(
  id: string,
  bytes: Uint8Array,
  authorization: unknown,
  transaction: WorkspaceTransactionContext,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline,
  profile?: AdmissionProfile,
): Promise<PreparedWorkspace> {
  let remote: Automerge.Doc<WorkspaceDocumentV2>
  try { remote = Automerge.load<WorkspaceDocumentV2>(bytes) }
  catch {
    throw new WorkspaceDocumentRejectedError({ code: "invalid_workspace_bytes", message: "The document could not be decoded." })
  }
  let local: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    const currentFormat = validateRemoteWorkspace(remote, id)
    local = await mergeAuthorizationBase(id, remote, transaction)
    if (!currentFormat && (!local || local.formatVersion !== 3))
      throw new WorkspaceDocumentRejectedError({ code: "unsupported_format", message: "Workspace owner must reopen this board in updated tincanban before sharing it." })
    if (receivedBasis && receivedHistoryBasisIdentity(receivedBasis)?.baselineId !== transaction.capturedBaselineId) {
      // A verified checkpoint replaces the old graph. Activation separately proves that it covers the stored heads.
      return { phase: "ready", remote, local, receivedBasis,
        admission: await evaluateIncomingWorkspaceAdmission(undefined, remote, authorization, [], receivedBasis) }
    }
    const opened = await openAdmissionInputs(remote, authorization, local, receivedBasis, transaction, profile)
    if (opened.reused && local) return { phase: "unchanged", remote, local, ...opened.reused, receivedBasis: opened.basis }
    return await admitRemoteEvidence(local, remote, bytes, authorization, opened.evidence, opened.basis, transaction, profile)
  } catch (error) {
    releaseAdmissionDocuments(remote, local)
    throw error
  }
}

function journalAlreadyAdmits(local: Automerge.Doc<WorkspaceDocumentV2>, remote: Automerge.Doc<WorkspaceDocumentV2>,
  admission: WorkspaceAdmission) {
  return !admission.pendingHashes.length && !admission.quarantinedHashes.length &&
    documentHeads(local) === admission.authorizedHeads.slice().sort().join() &&
    Automerge.hasHeads(local, Automerge.getHeads(remote))
}

async function openAdmissionInputs(
  remote: Automerge.Doc<WorkspaceDocumentV2>,
  authorization: unknown,
  local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined,
  transaction: WorkspaceTransactionContext,
  profile?: AdmissionProfile,
) {
  const evidence = await transaction.loadCausalEvidence()
  const basis = receivedBasis ?? await transaction.getVerifiedReceivedHistoryBaseline()
  const reused = local ? await reusedDurableFrontier(local, remote, authorization, evidence, basis, transaction, profile) : undefined
  return { evidence, basis, reused }
}

async function reusedDurableFrontier(
  local: Automerge.Doc<WorkspaceDocumentV2>,
  remote: Automerge.Doc<WorkspaceDocumentV2>,
  authorization: unknown,
  evidence: StoredCausalEvidence | null,
  basis: WasmVerifiedReceivedHistoryBaseline | undefined,
  transaction: WorkspaceTransactionContext,
  profile?: AdmissionProfile,
) {
  if (!evidence) return
  if (evidence.admissionCheckpoint?.incremental) {
    const verified = await recognizeAdmittedIncrementalFrontier(local, remote, authorization, evidence, transaction, profile)
    if (!verified) return
    const replay = storedFrontierProof(verified.evidence)
    if (replay) return { replay, credentialFingerprint: verified.credentialFingerprint, incremental: true }
    return
  }
  const credentialFingerprint = await durableAdmittedFrontierCredential(local, remote, authorization, evidence, basis)
  if (credentialFingerprint === undefined) return
  const replay = storedFrontierProof(evidence)
  if (!replay || !fullyVerifiedIncomingInput(authorization, replay)) return
  return { replay, credentialFingerprint }
}

async function admitRemoteEvidence(
  local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>,
  remoteBytes: Uint8Array,
  authorization: unknown,
  evidence: StoredCausalEvidence | null,
  basis: WasmVerifiedReceivedHistoryBaseline | undefined,
  transaction: WorkspaceTransactionContext,
  profile?: AdmissionProfile,
): Promise<PreparedWorkspace> {
  const ready = (admission: WorkspaceAdmission): PreparedWorkspace => ({ phase: "ready", remote, local, receivedBasis: basis, admission })
  if (!local && !evidence) return ready(await importIncomingWorkspaceHistory(remote, authorization, basis))
  const prior = (evidence?.authorizationEvidence ?? []) as WorkspaceChangeAuthorization[]
  if (local && !evidence?.admissionCheckpoint && await transaction.readEngineCheckpoint()) {
    const admission = await importIncomingWorkspaceHistory(remote, authorization, basis, { doc: local, prior })
    if (journalAlreadyAdmits(local, remote, admission)) {
      return { phase: "unchanged", remote, local, replay: admission, credentialFingerprint: admission.credentialFingerprint, receivedBasis: basis }
    }
    return ready(admission)
  }
  const base = await incomingLocalAdmissionBase(local, evidence, transaction, basis, profile)
  if (evidence && (!local || hasUnresolvedCausalChanges(evidence))) {
    const request: RemoteCausalSourceRequest = { kind: "remote-causal-source", workspaceId: remote.id,
      evidenceBytes: evidence.bytes, remoteBytes }
    const source = await prepareIncomingCausalSource(request)
    return ready(await evaluatePreparedWorkspaceAdmission(source, authorization, prior, basis, evidence, base))
  }
  return ready(await evaluateIncomingWorkspaceAdmission(local, remote, authorization, prior, basis, evidence ?? undefined, base))
}

async function prepareIncomingCausalSource(request: RemoteCausalSourceRequest) {
  if (typeof window === "undefined") {
    const { prepareRemoteCausalSource } = await import("./workspaceCausalSource")
    return prepareRemoteCausalSource(request)
  }
  const { prepareCausalSourceInWorker } = await import("./workspaceDocumentWorkerClient")
  return prepareCausalSourceInWorker(request)
}

async function incomingLocalAdmissionBase(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  evidence: StoredCausalEvidence | null, transaction: WorkspaceTransactionContext,
  basis: WasmVerifiedReceivedHistoryBaseline | undefined, profile?: AdmissionProfile) {
  if (!local || !evidence?.admissionCheckpoint?.incremental) return
  const incremental = basis ? undefined : await admittedLocalIncrementalFrontier(local, evidence, transaction, profile)
  if (incremental) return localAdmissionBase(incremental)
  const { credentialFingerprint } = await localWorkspaceAdmissionAuthority(local, profile)
  return retainedWorkspaceDeltaBase(local, transaction, credentialFingerprint)
}

function localAdmissionBase({ evidence, authority, credentialFingerprint }: AdmittedIncrementalFrontier):
  WorkspaceAdmissionBase & { credentialFingerprint: string } {
  return { document: evidence.bytes, heads: evidence.admissionCheckpoint!.projectionHeads, decisions: evidence.decisions, credentialFingerprint,
    records: evidence.authorizationEvidence as WorkspaceChangeAuthorization[], authorityIdentity: admissionAuthorityIdentity(authority) }
}

function validateRemoteWorkspace(remote: Automerge.Doc<WorkspaceDocumentV2>, id: string): boolean {
  if (remote.id !== id) {
    throw new WorkspaceDocumentRejectedError({
      code: "workspace_id_mismatch",
      message: "The document id does not match the invited workspace.",
    });
  }
  const validation = validateWorkspaceDoc(remote);
  if (!validation.ok && (remote as unknown as { formatVersion: number }).formatVersion !== 2)
    throw new WorkspaceDocumentRejectedError(validation.error);
  if (!validation.ok) {
    const migration = planWorkspaceMigration(remote, new Date().toISOString());
    if (!migration.ok) throw new WorkspaceDocumentRejectedError(migration.error);
  }
  return validation.ok
}

async function mergeAuthorizationBase(
  id: string,
  remote: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext,
) {
  const local = (await transaction.loadWorkspaceDoc())?.doc;
  if (local && !sharesBoard(local, remote)) {
    Automerge.free(local)
    throw new Error(`Workspace conflict: ${id} identifies different boards. Nothing was replaced.`);
  }
  return local;
}

function sharesBoard(
  local: Automerge.Doc<WorkspaceDocumentV2>,
  remote: Automerge.Doc<WorkspaceDocumentV2>,
): boolean {
  return Object.values(local.entities).some(
    (entity) =>
      hasEntityKind(entity, "board") && hasEntityKind(remote.entities[entity.id], "board"),
  );
}

type AdmittedIncrementalFrontier = {
  evidence: StoredCausalEvidence
  credentialFingerprint: string
  authority: WorkspaceWriteAuthorityEvidence
}

/** Local incremental frontier already admitted at this captured revision. Undefined asks for strict admission. */
export async function recognizeAdmittedIncrementalFrontier(local: Automerge.Doc<WorkspaceDocumentV2>,
  remote: Automerge.Doc<WorkspaceDocumentV2>, authorization: unknown, evidence: StoredCausalEvidence | null | undefined,
  transaction: WorkspaceTransactionContext, profile?: AdmissionProfile): Promise<Omit<AdmittedIncrementalFrontier, "authority"> | undefined> {
  if (remote.id !== local.id || documentHeads(local) !== documentHeads(remote)) return
  const verified = await admittedLocalIncrementalFrontier(local, evidence, transaction, profile)
  if (!verified) return
  const records = packetMatchingVerifiedAuthority(authorization, verified.authority)
  if (!records || !packetProofsMatchFrontier(records, authorization, verified.evidence)) return
  const current = await localWorkspaceAdmissionAuthority(local, profile)
  if (current.credentialFingerprint !== verified.credentialFingerprint ||
    canonicalizeJson(current.authority) !== canonicalizeJson(verified.authority)) {
    throw new Error("Workspace authority changed during validation. Retry synchronization.")
  }
  return { evidence: verified.evidence, credentialFingerprint: verified.credentialFingerprint }
}

async function admittedLocalIncrementalFrontier(local: Automerge.Doc<WorkspaceDocumentV2>,
  evidence: StoredCausalEvidence | null | undefined, transaction: WorkspaceTransactionContext,
  profile?: AdmissionProfile): Promise<AdmittedIncrementalFrontier | undefined> {
  const revision = transaction.capturedRevision
  const frontier = await reusableDeltaAdmission(local, transaction, profile, false)
  if (!frontier || !incrementalEvidenceMatchesFrontier(evidence, frontier, local, transaction)) return
  const current = await localWorkspaceAdmissionAuthority(local, profile)
  if (!matchesWorkspaceAdmissionAuthority(frontier.authorityFingerprint, current.fingerprint)) return
  const latest = await transaction.readDeltaFrontier()
  if (!sameFrontier(latest, frontier) || !sameFrontier(transaction.capturedFrontier, frontier) || transaction.capturedRevision !== revision) return
  const checked = await localWorkspaceAdmissionAuthority(local, profile)
  if (checked.fingerprint !== current.fingerprint) throw new Error("Workspace authority changed during validation. Retry synchronization.")
  return { evidence, credentialFingerprint: checked.credentialFingerprint, authority: checked.authority }
}

function incrementalEvidenceMatchesFrontier(evidence: StoredCausalEvidence | null | undefined, frontier: WorkspaceDeltaFrontier,
  local: Automerge.Doc<WorkspaceDocumentV2>,
  transaction: WorkspaceTransactionContext): evidence is StoredCausalEvidence {
  const checkpoint = evidence?.admissionCheckpoint
  if (!evidence?.authorizationEvidence?.length || !evidence.decisions.length || !checkpoint?.incremental) return false
  if (evidence.decisions.some(decision => decision.status.type !== "admitted")) return false
  if (documentHeads(local) !== [...frontier.heads].sort().join() || !frontier.heads.every(head =>
    evidence.decisions.some(decision => decision.hash === head && decision.status.type === "admitted"))) return false
  const bound = { policy: checkpoint.policy, inputHash: checkpoint.inputHash, projectionHeads: [...checkpoint.projectionHeads].sort(),
    decisionsHash: checkpoint.decisionsHash, incremental: true as const }
  const expected = { policy: frontier.policy, inputHash: frontier.chainHash, projectionHeads: [...frontier.heads].sort(),
    decisionsHash: frontier.chainHash, incremental: true as const }
  return canonicalizeJson(bound) === canonicalizeJson(expected) && sameFrontier(transaction.capturedFrontier, frontier)
}

function packetProofsMatchFrontier(records: unknown[], authorization: unknown, evidence: StoredCausalEvidence) {
  const stored = evidence.authorizationEvidence
  if (!stored?.length) return false
  try {
    if (!hasOnlyStoredAdmissionProofs(records, stored)) return false
    return fullyVerifiedIncomingInput(authorization, { decisions: evidence.decisions,
      admittedHashes: evidence.decisions.map(decision => decision.hash),
      verifiedAuthorizations: stored as WorkspaceChangeAuthorization[] })
  } catch { return false }
}

function sameFrontier(left: WorkspaceDeltaFrontier | null | undefined, right: WorkspaceDeltaFrontier) {
  return Boolean(left && !left.invalidated && canonicalizeJson(left) === canonicalizeJson(right))
}

function documentHeads(doc: Automerge.Doc<WorkspaceDocumentV2>) {
  return Automerge.getHeads(doc).sort().join()
}

function storedFrontierProof(evidence: StoredCausalEvidence): VerifiedIncomingAdmission | undefined {
  const records = evidence.authorizationEvidence as WorkspaceChangeAuthorization[] | undefined
  if (!records?.length || !evidence.decisions.length) return
  return { decisions: evidence.decisions, verifiedAuthorizations: records,
    admittedHashes: evidence.decisions.filter(decision => decision.status.type === "admitted").map(decision => decision.hash) }
}

export function releaseAdmissionDocuments(remote: Automerge.Doc<WorkspaceDocumentV2>, local?: Automerge.Doc<WorkspaceDocumentV2>) {
  Automerge.free(remote)
  if (local) Automerge.free(local)
}
