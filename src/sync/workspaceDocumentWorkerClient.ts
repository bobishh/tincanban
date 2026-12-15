import type { HistoryEntry } from "../domain/historyTypes"
import type { Context } from "@opentelemetry/api"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { Doc } from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceRole } from "../domain/permissions"
import { WorkspaceBoundaryPendingError, WorkspaceDocumentRejectedError, WorkspaceUnavailableError } from "../workspaceAvailability"
import type { WorkspaceAdmissionSource } from "../product-replica"
import type { WorkerHistoryBasis } from "./workspaceBasisAdmission"
import type { WorkspaceExportProgress, WorkspaceExportSummary } from "../domain/workspaceBundle"
import type { WorkspaceRecoveryRequest } from "./workspaceRecoveryWorkerOperations"
import type { RemoteCausalSourceRequest } from "./workspaceCausalSource"
import type { IncomingWorkspacePreflight } from "./workspaceIncomingAdmission"
import type { IncomingWorkspaceCommitRequest, IncomingWorkspaceCommitResult } from "./workspaceIncomingCommit"
import type { WorkspaceReclassificationRequest } from "./workspaceStartupAdmission"
import type { StoredDeltaAdmissionRequest, StoredRetainedDeltaBaseRequest } from "./workspaceDeltaAdmissionOperation"
import type { PeerHistoryReceiveInput, PeerHistoryReceiveOperation, PeerReceiveHostCall } from "./peerHistoryReceiveWorkerOperation"
import type { PeerHistoryObjectReader } from "./workspaceSetHistory"
import type { HistoryHostReply } from "./peerHistoryArchiveWorkerContract"
import { PeerHistoryReceiveTicket } from "./peerHistoryReceiveTicket"
import type { WorkspaceCommandInput, WorkspaceGenesisRequest } from "./workspaceCommandWorkerOperation"
import { withWorkspaceCommitGuard } from "./workspaceCommitGuard"
import { telemetryConfig, watchWorkerTelemetryConsent } from "./telemetryConfig"
import type { StoredAttachmentAccessRequest, WorkspaceDocumentInspection, WorkspaceDocumentInspectionResults,
  WorkspaceDocumentJob, WorkspaceDocumentOperation, WorkspaceDocumentReply, WorkspaceDocumentResult,
  WorkspaceSnapshotAccess } from "./workspaceDocumentInspection"

type Job = { resolve(result: WorkspaceDocumentResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>;
  onProgress?: (progress: WorkspaceExportProgress) => void }
const pending = new Map<number, Job>()

export async function evaluateWorkspaceInWorker(config: string, initial: string, checkpoint: string | undefined,
  action: string, now: number): Promise<string> {
  if (typeof Worker === "undefined") {
    const { evaluateWorkspace } = await import("../vendor/browser-policy/tincanban_browser_policy.js")
    return evaluateWorkspace(config, initial, checkpoint, action, now)
  }
  const result = await runDocumentJob({ kind: "workspace-engine", config, initial, checkpoint, action, now })
  if (typeof result !== "string") throw new Error("Document worker did not return workspace state")
  return result
}
let worker: Worker | undefined
let unwatchTelemetry: (() => void) | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
let nextId = 0
let selectedWorkspace: (() => string) | undefined
// Only a routing hint. The worker verifies every reuse against its current storage basis.
let lastReusableIncomingPacket: { workspaceId: string; byteLength: number } | undefined

export function keepWorkspaceDocumentWorkerReady(readWorkspaceId: () => string) {
  selectedWorkspace = readWorkspaceId
  return () => {
    if (selectedWorkspace !== readWorkspaceId) return
    selectedWorkspace = undefined
    if (worker) scheduleIdleRelease(worker)
  }
}

function scheduleIdleRelease(target: Worker) {
  clearTimeout(idleTimer)
  if (pending.size || selectedWorkspace?.()) return
  idleTimer = setTimeout(() => {
    if (!pending.size && !selectedWorkspace?.()) retire(target)
  }, 30_000)
}

function retire(target: Worker, error?: Error): void {
  if (worker !== target) return
  clearTimeout(idleTimer)
  target.terminate()
  unwatchTelemetry?.()
  unwatchTelemetry = undefined
  worker = undefined
  lastReusableIncomingPacket = undefined
  for (const job of pending.values()) {
    clearTimeout(job.timer)
    job.reject(error ?? new Error("Workspace document worker stopped"))
  }
  pending.clear()
}

function documentWorker() {
  if (worker) return worker
  const target = new Worker(new URL("./workspaceDocumentWorker.ts", import.meta.url), { type: "module", name: "workspace-document" })
  worker = target
  unwatchTelemetry = watchWorkerTelemetryConsent(target)
  target.onmessage = ({ data }: MessageEvent<WorkspaceDocumentReply>) => {
    if (worker !== target) return
    const job = pending.get(data.id)
    if (!job) return
    if ("progress" in data) { job.onProgress?.(data.progress); return }
    if ("error" in data && data.fatal) { retire(target, new Error(data.error)); return }
    pending.delete(data.id)
    clearTimeout(job.timer)
    if ("error" in data) job.reject(documentJobError(data))
    else job.resolve(data.result)
    if (pending.size === 0) scheduleIdleRelease(target)
  }
  target.onerror = event => {
    event.preventDefault()
    retire(target, new Error(event.message || "Workspace document inspection failed"))
  }
  target.onmessageerror = () => retire(target, new Error("Workspace document result could not be decoded"))
  return target
}

function documentJobError(data: Extract<WorkspaceDocumentReply, { error: string }>): Error {
  if (data.rejectedDocument) return new WorkspaceDocumentRejectedError(data.rejectedDocument)
  if (data.boundaryPending) return new WorkspaceBoundaryPendingError()
  return new Error(data.error)
}

export async function inspectDocument<Request extends WorkspaceDocumentInspection>(request: Request):
  Promise<WorkspaceDocumentInspectionResults[Request["kind"]]> {
  if (typeof window === "undefined") {
    const { inspectWorkspaceDocument } = await import("./workspaceDocumentInspection")
    return inspectWorkspaceDocument(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
  }
  return runDocumentJob(request) as Promise<WorkspaceDocumentInspectionResults[Request["kind"]]>
}

export async function readWorkspaceBytesInWorker(workspaceId: string, source: "raw" | "admitted" = "raw") {
  const result = await runDocumentJob({ kind: source === "admitted" ? "stored-admitted-bytes" : "stored-bytes", workspaceId })
  if (result === null || result instanceof Uint8Array) return result
  throw new Error("Workspace snapshot worker returned an unexpected result")
}

export async function readWorkspaceSnapshotInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-materialized-snapshot", workspaceId })
  if (result && typeof result === "object" && "materializedSnapshot" in result) return result.materializedSnapshot
  throw new Error("Workspace snapshot worker returned an unexpected snapshot")
}

export async function readHistoryBaselineIdInWorker(workspaceId: string): Promise<string | null> {
  const result = await runDocumentJob({ kind: "stored-history-baseline-id", workspaceId })
  if (typeof result === "string" || result === null) return result
  throw new Error("Workspace history worker returned an unexpected baseline")
}

export async function readWorkspaceArchiveDatesInWorker(workspaceIds: string[]) {
  const result = await runDocumentJob({ kind: "stored-workspace-archive-dates", workspaceIds })
  if (result && typeof result === "object" && "archiveDates" in result) return result.archiveDates
  throw new Error("Workspace catalog worker returned unexpected archive dates")
}

export async function readHistoryProgressInWorker(workspaceId: string, mode: "read" | "initialize") {
  const result = await runDocumentJob({ kind: "history-progress", workspaceId, mode })
  if (result && typeof result === "object" && "historyProgress" in result) return result.historyProgress
  throw new Error("Workspace history worker returned an unexpected counter")
}

export async function preflightIncomingWorkspaceInWorker(workspaceId: string, bytes: Uint8Array, authorization: unknown,
  profile: IncomingWorkspacePreflight["profile"], basis: IncomingWorkspacePreflight["basis"]): Promise<void> {
  const copy = bytes.slice()
  const result = await runDocumentJob({ kind: "incoming-workspace-preflight", workspaceId,
    packet: { bytes: copy, authorization }, profile, basis }, undefined, [copy.buffer])
  if (result !== true) throw new Error("Workspace preflight worker did not confirm validation")
}

export async function commitIncomingWorkspaceInWorker(request: Omit<IncomingWorkspaceCommitRequest, "kind" | "guard">,
  guard: (writing: boolean) => Promise<string[] | null>): Promise<IncomingWorkspaceCommitResult> {
  const { workspaceId, profile, basis, packet: { bytes, authorization } } = request
  const recent = lastReusableIncomingPacket
  if (!basis && recent?.workspaceId === workspaceId && recent.byteLength === bytes.byteLength) {
    const copy = bytes.slice()
    let revision: string | undefined
    await withWorkspaceCommitGuard(async (writing, _purpose, reusedRevision) => {
      revision = reusedRevision
      return guard(writing)
    }, port => runDocumentJob({ kind: "incoming-workspace-preflight", workspaceId, profile,
      packet: { bytes: copy, authorization }, reuseGuard: port }, undefined, [port, copy.buffer]))
    if (revision !== undefined) return { phase: "committed", revision }
  }
  const copy = bytes.slice()
  const result = await withWorkspaceCommitGuard(guard, port => runDocumentJob({ ...request, kind: "incoming-workspace-commit", guard: port,
    packet: { ...request.packet, bytes: copy } }, undefined, [port, copy.buffer]))
  if (!result || typeof result !== "object" || !("incomingCommit" in result)) {
    throw new Error("Workspace commit worker returned an unexpected result")
  }
  const commit = result.incomingCommit
  if (!basis && commit.phase === "committed" && commit.packetReusable) lastReusableIncomingPacket = { workspaceId, byteLength: bytes.byteLength }
  return commit
}

export async function executeWorkspaceCommandInWorker(request: WorkspaceCommandInput,
  ensureCurrent: (writing: boolean) => Promise<string[] | null>) {
  const result = await withWorkspaceCommitGuard(ensureCurrent, port =>
    runDocumentJob({ ...request, kind: "stored-workspace-command", guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "editorUpdate" in result) return result.editorUpdate
  throw new Error("Workspace command worker returned an unexpected result")
}

export async function createWorkspaceInWorker(request: Omit<WorkspaceGenesisRequest, "kind" | "guard">,
  ensureCurrent: (writing: boolean) => void) {
  const result = await withWorkspaceCommitGuard(async writing => { ensureCurrent(writing); return null },
    port => runDocumentJob({ ...request, kind: "workspace-genesis", guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "editorSnapshot" in result) return result.editorSnapshot
  throw new Error("Workspace genesis worker returned an unexpected result")
}

export async function readWorkspaceEditorUpdateInWorker(workspaceId: string, heads: string[]) {
  const result = await runDocumentJob({ kind: "stored-editor-update", workspaceId, heads })
  if (result && typeof result === "object" && "editorUpdate" in result) return result.editorUpdate
  if (result === null) return null
  throw new Error("Workspace editor update worker returned an unexpected result")
}

export async function readWorkspaceEditorSnapshotInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-editor-snapshot", workspaceId })
  if (result && typeof result === "object" && "editorSnapshot" in result) return result.editorSnapshot
  if (result === null) return null
  throw new Error("Workspace editor snapshot worker returned an unexpected result")
}

export async function reclassifyStoredWorkspaceInWorker(request: Omit<WorkspaceReclassificationRequest, "kind" | "guard" | "traceparent">,
  ensureCurrent: (writing: boolean, purpose?: "workspace-changes") => void, diagnosticContext?: Context) {
  const traceparent = request.diagnostics && diagnosticContext
    ? (await import("./diagnosticTraceContext")).diagnosticTraceparent(diagnosticContext) : undefined
  const result = await withWorkspaceCommitGuard(async (writing, purpose) => { ensureCurrent(writing, purpose); return null }, port =>
    runDocumentJob({ ...request, kind: "stored-workspace-reclassification", traceparent, guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "reclassification" in result) return result.reclassification
  throw new Error("Workspace reclassification worker returned an unexpected result")
}

export async function checkStoredDeltaAdmissionInWorker(request: Omit<StoredDeltaAdmissionRequest, "kind" | "guard">,
  beforeInstall: () => void) {
  const result = await withWorkspaceCommitGuard(async () => { beforeInstall(); return null }, port =>
    runDocumentJob({ ...request, kind: "stored-delta-admission", guard: port }, undefined, [port]))
  if (result && typeof result === "object" && "deltaAdmission" in result) return result.deltaAdmission
  throw new Error("Workspace delta admission worker returned an unexpected result")
}

export async function readRetainedDeltaBaseInWorker(request: Omit<StoredRetainedDeltaBaseRequest, "kind">) {
  const result = await runDocumentJob({ ...request, kind: "stored-retained-delta-base" })
  if (result && typeof result === "object" && "retainedDeltaBase" in result) return result.retainedDeltaBase
  throw new Error("Workspace delta recovery worker returned an unexpected result")
}

export async function readStoredWorkspaceOwner(workspaceId: string): Promise<string | undefined> {
  const result = await runDocumentJob({ kind: "stored-owner", workspaceId })
  return typeof result === "string" ? result : undefined
}

export async function readStoredMemberProfileData(workspaceId: string, personId: string): Promise<string | null> {
  const result = await runDocumentJob({ kind: "stored-member-profile", workspaceId, personId })
  if (result === null) throw new WorkspaceUnavailableError()
  if (result && typeof result === "object" && "memberProfileData" in result) return result.memberProfileData
  throw new Error("Member profile worker returned an unexpected result")
}

export async function readStoredWorkspaceSummary(workspaceId: string, classifyDefault?: boolean) {
  const result = await runDocumentJob({ kind: "stored-workspace-summary", workspaceId, classifyDefault })
  if (result === null || typeof result === "object" && result && "boardId" in result) return result
  throw new Error("Workspace summary worker returned an unexpected result")
}

export async function readStoredReplicaAutomationRoutes(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-replica-automation-routes", workspaceId })
  if (result && typeof result === "object" && "replicaAutomationRoutes" in result) return result.replicaAutomationRoutes
  throw new Error("Current workspace changed during Worker discovery")
}

export async function readStoredAttachmentAccess(workspaceId: string, reference: StoredAttachmentAccessRequest["reference"],
  authorization?: StoredAttachmentAccessRequest["authorization"]) {
  const result = await runDocumentJob({ kind: "stored-attachment-access", workspaceId, reference, authorization })
  if (result && typeof result === "object" && "attachmentAccess" in result) return result.attachmentAccess
  throw new Error("Attachment reference is missing or changed")
}

export async function readStoredWorkspaceAttachment(workspaceId: string, blobId: string) {
  const result = await runDocumentJob({ kind: "stored-attachment-reference", workspaceId, blobId })
  if (result === null) throw new WorkspaceUnavailableError()
  if (typeof result === "object" && "attachmentReference" in result) return result.attachmentReference
  throw new Error("Workspace attachment worker returned an unexpected result")
}

export async function readIdentityBoardPlanInWorker(profile: Pick<LocalProfile, "identity" | "device" | "certificate">, excludedIds: string[]) {
  const result = await runDocumentJob({ kind: "stored-identity-board-plan", profile, excludedIds })
  if (result && typeof result === "object" && "identityBoardPlan" in result) return result.identityBoardPlan
  throw new Error("Identity board worker returned an unexpected result")
}

export async function setCausalReviewDismissalInWorker(workspaceId: string, changeHash: string, dismissed: boolean) {
  const result = await runDocumentJob({ kind: "causal-review-dismissal", workspaceId, changeHash, dismissed })
  if (result !== true) throw new Error("Workspace review worker did not confirm the change")
}

export async function readCausalReviewInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-causal-preview", workspaceId })
  if (result && typeof result === "object" && "causalReview" in result) return result.causalReview
  throw new Error("Workspace review worker returned an unexpected result")
}

export async function prepareCausalSourceInWorker(request: RemoteCausalSourceRequest) {
  const result = await runDocumentJob(request)
  if (result && typeof result === "object" && "incomingHashes" in result) return result
  throw new Error("Workspace history worker returned an unexpected result")
}

export async function readStoredWorkspaceAccess(workspaceId: string, { identity, device, certificate }: LocalProfile, authorityFingerprint?: string) {
  const result = await runDocumentJob({ kind: "stored-workspace-access", workspaceId, profile: { identity, device, certificate }, authorityFingerprint })
  if (result === null) return null
  if (result && typeof result === "object" && "workspaceAccess" in result) return result.workspaceAccess
  throw new Error("Workspace access worker returned an unexpected result")
}

export async function readStoredWorkspaceRole(workspaceId: string, profile: LocalProfile, authorityFingerprint?: string): Promise<WorkspaceRole | null> {
  return (await readStoredWorkspaceAccess(workspaceId, profile, authorityFingerprint))?.role ?? null
}

export async function coversStoredWorkspaceFrontier(workspaceId: string, heads: readonly string[], source?: readonly string[]) {
  return await runDocumentJob({ kind: "stored-frontier", workspaceId, heads, source }) === true
}

export async function readStoredItemHistory(workspaceId: string, entityId: string, heads: string[]): Promise<HistoryEntry[] | null> {
  const result = await runDocumentJob({ kind: "item-history", workspaceId, entityId, heads })
  return Array.isArray(result) ? result as HistoryEntry[] : null
}

export async function readStoredWorkspaceAttachments(workspaceId: string): Promise<BlobDescriptor[] | null> {
  const result = await runDocumentJob({ kind: "stored-attachments", workspaceId })
  return Array.isArray(result) ? result as BlobDescriptor[] : null
}

export async function readStoredWorkspaceMirrorAttachments(workspaceId: string) {
  const result = await runDocumentJob({ kind: "stored-attachments", workspaceId, mirror: true })
  return result && typeof result === "object" && "mirrorAttachments" in result ? result.mirrorAttachments : null
}

export async function readSnapshotAccess(bytes: Uint8Array, { identity, device, certificate }: LocalProfile,
  decideHeadlessRole: (doc: Doc<WorkspaceDocumentV2>) => Promise<WorkspaceRole>): Promise<WorkspaceSnapshotAccess> {
  if (typeof window === "undefined") {
    const { inspectWorkspaceSnapshotAccess } = await import("./workspaceDocumentInspection")
    return inspectWorkspaceSnapshotAccess(bytes, decideHeadlessRole)
  }
  const result = await runDocumentJob({ kind: "snapshot-access", bytes, profile: { identity, device, certificate } })
  if (!result || typeof result !== "object" || !("role" in result)) throw new Error("Workspace access worker returned an unexpected result")
  return result
}

export async function runBasisAdmissionInWorker(source: Omit<WorkspaceAdmissionSource, "receivedBasis">,
  coordinates: WorkerHistoryBasis, mode: "admission" | "import") {
  const result = await runDocumentJob({ kind: "basis-admission", source, coordinates, mode })
  if (!result || typeof result !== "object" || !("authorizedDocument" in result)) {
    throw new Error("Workspace admission worker returned an unexpected result")
  }
  return result
}

export async function exportWorkspaceBundleInWorker(workspaceId: string) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "single", workspaceId })
  if (result && typeof result === "object" && "bytes" in result && "missingAttachmentCount" in result && "title" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function exportAllWorkspaceBundlesInWorker(available: readonly WorkspaceExportSummary[],
  archived: readonly WorkspaceExportSummary[], onProgress?: (progress: WorkspaceExportProgress) => void) {
  const result = await runDocumentJob({ kind: "workspace-bundle-export", mode: "all", available, archived }, onProgress)
  if (result && typeof result === "object" && "workspaceCount" in result) return result
  throw new Error("Workspace export worker returned an unexpected result")
}

export async function importWorkspaceBundleInWorker(file: File) {
  const result = await runDocumentJob({ kind: "workspace-bundle-import", file })
  if (result && typeof result === "object" && "importedDocument" in result) return result
  throw new Error("Workspace import worker returned an unexpected result")
}

export async function verifyWorkspaceRecoveryInWorker(request: WorkspaceRecoveryRequest) {
  if (typeof window === "undefined") {
    const { inspectWorkspaceRecoveryFile } = await import("./workspaceRecoveryWorkerOperations")
    return inspectWorkspaceRecoveryFile(request)
  }
  const result = await runDocumentJob(request)
  if (result && typeof result === "object" && ("preview" in result || "restoration" in result)) return result
  throw new Error("Workspace recovery worker returned an unexpected result")
}

export async function readStoredAccessControlGraph(workspaceId: string, heads: string[], snapshot: Record<string, unknown>) {
  const result = await runDocumentJob({ kind: "stored-access-control-graph", workspaceId, heads, snapshot })
  if (result && typeof result === "object" && "accessControlGraph" in result) return result.accessControlGraph
  throw new Error("Workspace document worker returned an unexpected access graph")
}

export async function receivePeerHistoryInWorker(input: Omit<PeerHistoryReceiveInput, "invitationScope" | "authorizeAncestor">,
  reader: PeerHistoryObjectReader, ensureCurrent: () => void): Promise<PeerHistoryReceiveTicket> {
  const guard = async () => { ensureCurrent(); await reader.ensureCurrent(); ensureCurrent() }
  await guard()
  const target = documentWorker()
  const { workspaceId } = input
  const result = await runPeerReceiveJob({ ...input, kind: "peer-history-receive",
    invitationScope: reader.invitationScopeAuthority?.(workspaceId), authorizeAncestor: Boolean(reader.authorizeVerifiedHistoryAncestor) }, reader, guard)
  if (!result || typeof result !== "object" || !("peerReceive" in result) || !result.peerReceive.peerReceiveId) {
    throw new Error("Peer history worker returned an unexpected result")
  }
  const { peerReceive } = result
  const peerReceiveId = peerReceive.peerReceiveId!
  let released = false
  return new PeerHistoryReceiveTicket(workspaceId, peerReceive, async () => {
    await guard()
    if (released || worker !== target) throw new WorkspaceBoundaryPendingError()
    const activated = await runPeerReceiveJob({ kind: "peer-history-activate", workspaceId, peerReceiveId }, reader, guard)
    if (activated !== true) throw new Error("Peer history worker returned an unexpected activation result")
  }, () => {
    if (released) return
    released = true
    if (worker === target) void runDocumentJob({ kind: "peer-history-release", peerReceiveId }).catch(() => undefined)
  })
}

function runPeerReceiveJob(request: Omit<Extract<PeerHistoryReceiveOperation, { kind: "peer-history-receive" }>, "host"> |
  Omit<Extract<PeerHistoryReceiveOperation, { kind: "peer-history-activate" }>, "host">,
  reader: PeerHistoryObjectReader, guard: () => Promise<void>) {
  const channel = new MessageChannel()
  channel.port1.onmessage = ({ data, ports: [reply] }: MessageEvent<PeerReceiveHostCall>) => {
    if (reply) void answerPeerReceiveHostCall(data, reader, guard, reply).catch(() => undefined)
  }
  return runDocumentJob({ ...request, host: channel.port2 }, undefined, [channel.port2])
    .finally(() => { channel.port1.close(); channel.port2.close() })
}

async function answerPeerReceiveHostCall(call: PeerReceiveHostCall, reader: PeerHistoryObjectReader, guard: () => Promise<void>, reply: MessagePort) {
  try {
    await guard()
    const result = call.kind === "guard" ? undefined : await readPeerReceiveHostValue(reader, call)
    if (call.kind !== "guard") await guard()
    reply.postMessage({ result } satisfies HistoryHostReply)
  } catch (error) {
    reply.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies HistoryHostReply)
  } finally { reply.close() }
}

function readPeerReceiveHostValue(reader: PeerHistoryObjectReader, call: Exclude<PeerReceiveHostCall, { kind: "guard" }>) {
  switch (call.kind) {
    case "readBaseline": return reader.readBaseline(...call.args)
    case "readDocument": return reader.readDocument(...call.args)
    case "read": return reader.read(...call.args)
    case "authorizeVerifiedHistoryAncestor":
      if (!reader.authorizeVerifiedHistoryAncestor) throw new Error("Peer workspace reader cannot authorize retained history")
      return reader.authorizeVerifiedHistoryAncestor(...call.args)
  }
}

function runDocumentJob(request: WorkspaceDocumentOperation, onProgress?: (progress: WorkspaceExportProgress) => void, transfer?: Transferable[]) {
  const target = documentWorker()
  clearTimeout(idleTimer)
  return new Promise<WorkspaceDocumentResult>((resolve, reject) => {
    const id = ++nextId
    const timeout = request.kind === "workspace-bundle-export" || request.kind === "workspace-bundle-import" ||
      request.kind === "workspace-recovery-admission" ||
      request.kind === "peer-history-receive" ? 300_000 : 60_000
    const timer = setTimeout(() => retire(target, new Error(`Workspace document operation timed out (${request.kind})`)), timeout)
    pending.set(id, { resolve, reject, timer, onProgress })
    const job: WorkspaceDocumentJob = { id, request, telemetryEnabled: telemetryConfig().enabled }
    try { target.postMessage(job, transfer ?? []) }
    catch (error) { retire(target, new Error(String(error))) }
  })
}
