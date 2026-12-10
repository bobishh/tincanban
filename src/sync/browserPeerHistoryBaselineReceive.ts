import { inspectDocument } from "./workspaceDocumentWorkerClient"
import { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { StoredWorkspaceSnapshot } from "../storageJournal"
import { readWorkspaceBasisSnapshot, readWorkspaceSnapshot } from "../storageJournal"
import { WorkspaceUnavailableError } from "../workspaceAvailability"
import { defaultStorage } from "../storage"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { PeerHistoryBaselineDescriptor, PeerHistoryObjectReader } from "./workspaceSet"
import { verifyPeerReceivedHistoryBaseline } from "./peerHistoryBaselineReceiver"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import type { useTincanban } from "../state"
import { peerStore } from "./peerStore"
import { preflightPeerHistoryAncestors } from "./peerHistoryAncestorPreflight"
import { readVerifiedHistoryAncestors, type VerifiedHistoryAncestors } from "./verifiedHistoryAncestors"
import { archiveContainsHead, type HistoryCatalogue } from "./archiveCatalogueCoverage"
import type { WireHistoryBaseline } from "../product-replica"
import type { WorkspaceHistoryFrontierProofs } from "./workspaceEngineHistory"
import { HistoryAncestorBudget } from "./historyAncestorBudget"

type VerifiedPeerReceive = { ancestors: VerifiedHistoryAncestors; heads: string[]; coverage: FrontierCoverage }
type FrontierCoverage = { proofs: WorkspaceHistoryFrontierProofs; budget: HistoryAncestorBudget }
const verifiedReceives = new WeakMap<WasmVerifiedReceivedHistoryBaseline, VerifiedPeerReceive>()
const decoder = new TextDecoder("utf-8", { fatal: true })
type HistorySnapshotReader = Pick<ReturnType<typeof useTincanban>, "readWorkspaceBytes">
type PeerHistoryRuntime = HistorySnapshotReader & { getCurrentProfile(): { identity: { personId: string } } | null }

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}
function sameSnapshot(left: { bytes: Uint8Array; heads: string[]; revision: string | undefined; baselineId?: string },
  right: { bytes: Uint8Array; heads: string[]; revision: string | undefined; baselineId?: string }) {
  return left.revision === right.revision && left.baselineId === right.baselineId && sameBytes(left.bytes, right.bytes) &&
    left.heads.length === right.heads.length && left.heads.every((head, index) => head === right.heads[index])
}
type PeerBaselinePayload = { workspaceId: string; baselineId: string; sourceHeads: string[]; archive?: HistoryCatalogue }
function readPeerBaselinePayload(basis: WasmVerifiedReceivedHistoryBaseline): PeerBaselinePayload {
  const envelope = basis.envelope() as unknown as { payload?: unknown }
  const payload = envelope.payload
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Peer history baseline payload is invalid")
  const value = payload as Record<string, unknown>
  if (typeof value.workspaceId !== "string" || typeof value.baselineId !== "string" || !Array.isArray(value.sourceHeads) ||
      !value.sourceHeads.every((head): head is string => typeof head === "string")) throw new Error("Peer history baseline payload is invalid")
  return { workspaceId: value.workspaceId, baselineId: value.baselineId, sourceHeads: value.sourceHeads,
    archive: value.archive as HistoryCatalogue | undefined }
}
async function readLocalSnapshot(workspaceId: string, tincanban: HistorySnapshotReader) {
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  if (!revision) return { bytes: new Uint8Array(), heads: [], revision: undefined as string | undefined }
  let bytes: Uint8Array
  try { bytes = await tincanban.readWorkspaceBytes(workspaceId) }
  catch (error) {
    if (!(error instanceof WorkspaceUnavailableError) || await readWorkspaceSnapshot(workspaceId)) throw error
    return { bytes: new Uint8Array(), heads: [], revision }
  }
  const { heads } = await inspectDocument({ kind: "metadata", bytes })
  return { bytes, heads, revision }
}

type ReceiveInput = { workspaceId: string; descriptor: PeerHistoryBaselineDescriptor;
  baselineDocument: Uint8Array; reader: PeerHistoryObjectReader; tincanban: PeerHistoryRuntime; ensureCurrent(): void }
function captureReceiveInput(input: ReceiveInput): ReceiveInput {
  const captured = { ...input, baselineDocument: input.baselineDocument.slice(), descriptor: structuredClone(input.descriptor) }
  if (!captured.workspaceId || captured.workspaceId.length > 256 || captured.descriptor.documentLength !== captured.baselineDocument.length) {
    throw new Error("Peer history bootstrap does not match its bounded descriptor")
  }
  return captured
}

async function previousVerifiedBasis(workspaceId: string, personId: string, guard: () => void): Promise<{ basis?: WasmVerifiedReceivedHistoryBaseline; owned: boolean }> {
  let basis = await defaultStorage.getVerifiedReceivedHistoryBaseline(workspaceId, guard)
  let owned = false
  const repository = createReceivedHistoryBaselineRepository(workspaceId, guard)
  if (!basis && await repository.readActive()) {
    basis = await (await import("./historyBaselineStartup")).reverifyActiveHistoryForWorkspace(workspaceId, personId, guard) ?? undefined
    owned = Boolean(basis)
  }
  guard()
  return { basis, owned }
}

async function verifyIncomingBasis(captured: ReceiveInput, trustedScopeAuthority: unknown,
  previous: WasmVerifiedReceivedHistoryBaseline | undefined): Promise<WasmVerifiedReceivedHistoryBaseline> {
  const previousForVerification = previous && readPeerBaselinePayload(previous).baselineId === captured.descriptor.baselineId ? null : previous
  const candidate = await verifyPeerReceivedHistoryBaseline({ signedJson: decodeBlindBytes(captured.descriptor.signedJson),
    baselineDocument: captured.baselineDocument, trustedScopeAuthority, previous: previousForVerification,
    fetch: { ensureCurrent: captured.reader.ensureCurrent, read: (objectId, binding) => {
      if (!binding) throw new Error("Peer history proof read requires its archive binding")
      return captured.reader.read(objectId, binding, captured.descriptor.baselineId)
    } }, ensureCurrent: captured.ensureCurrent })
  try {
    captured.ensureCurrent()
    const payload = readPeerBaselinePayload(candidate)
    if (payload.workspaceId !== captured.workspaceId || payload.baselineId !== captured.descriptor.baselineId) {
      throw new Error("Peer history baseline differs from its descriptor")
    }
    return candidate
  } catch (error) { candidate.free(); throw error }
}

type PeerArchiveReader = Pick<ReceiveInput, "reader" | "ensureCurrent">

async function coversPeerHeads(captured: PeerArchiveReader, candidate: WasmVerifiedReceivedHistoryBaseline,
  payload: PeerBaselinePayload, missing: string[], ancestors: VerifiedHistoryAncestors, coverage: FrontierCoverage) {
  const lineage = [payload, ...readVerifiedHistoryAncestors(ancestors, candidate).map(parent =>
    (JSON.parse(decoder.decode(parent.signedJson)) as { payload: PeerBaselinePayload }).payload)].reverse()
  for (const hash of missing) {
    if (!await isCoveredByPeerArchive(captured, lineage, hash, coverage)) return false
  }
  return true
}

async function isCoveredByPeerArchive(captured: PeerArchiveReader, lineage: PeerBaselinePayload[], hash: string,
  { proofs, budget }: FrontierCoverage) {
  for (const payload of lineage) {
    if (payload.sourceHeads.includes(hash)) return true
    const objects = proofs.get(payload.baselineId) ?? new Map<string, Uint8Array>()
    proofs.set(payload.baselineId, objects)
    if (payload.archive && await archiveContainsHead(payload.archive, hash, async (objectId, maximum, binding) => {
      if (!binding) throw new Error("Peer history proof read requires its archive binding")
      const retained = objects.get(objectId)
      if (retained) return retained
      const bytes = await captured.reader.read(objectId, binding, payload.baselineId)
      captured.ensureCurrent()
      if (bytes) {
        if (bytes.length > maximum || objects.size >= 16_384) throw new Error("Peer frontier proof exceeds its retention bound")
        budget.add(bytes.length)
        objects.set(objectId, bytes.slice())
      }
      return bytes
    })) return true
    captured.ensureCurrent()
  }
  return false
}

async function readPeerReceiveState(captured: ReceiveInput) {
  const local = await readLocalSnapshot(captured.workspaceId, captured.tincanban)
  const progress = await defaultStorage.ensureHistoryProgress(captured.workspaceId)
  captured.ensureCurrent()
  if (progress.transitionId) throw new Error("Finish the current workspace history transition before receiving a peer baseline")
  return { ...local, baselineId: progress.baselineId ?? undefined }
}

async function verifyLocalReceiveState(captured: ReceiveInput, candidate: WasmVerifiedReceivedHistoryBaseline,
  ancestors: VerifiedHistoryAncestors, coverage: FrontierCoverage): Promise<string[]> {
  const payload = readPeerBaselinePayload(candidate)
  let before = await readPeerReceiveState(captured)
  for (let attempt = 0; attempt < 3; attempt++) {
    if (before.baselineId === payload.baselineId) {
      const repository = createReceivedHistoryBaselineRepository(captured.workspaceId, captured.ensureCurrent)
      if ((await repository.readActive())?.baselineId === payload.baselineId) return before.heads
    }
    const missing = before.heads.filter(head => !payload.sourceHeads.includes(head))
    if (missing.length && !await coversPeerHeads(captured, candidate, payload, missing, ancestors, coverage)) {
      throw new Error("Peer baseline does not cover a local workspace head")
    }
    const after = await readPeerReceiveState(captured)
    if (sameSnapshot(before, after)) return before.heads
    before = after
  }
  throw new Error("Workspace changed while peer history was being received")
}

/** Receive a bounded peer baseline. Native verifies owner authority; peer proofs never imply Rusty ciphertext correspondence. */
export async function receivePeerBrowserHistoryBaseline(input: {
  workspaceId: string
  descriptor: PeerHistoryBaselineDescriptor
  baselineDocument: Uint8Array
  reader: PeerHistoryObjectReader
  tincanban: PeerHistoryRuntime
  ensureCurrent(): void
}): Promise<WasmVerifiedReceivedHistoryBaseline> {
  if (typeof window !== "undefined") throw new Error("Peer history receive requires a worker")
  const captured = captureReceiveInput(input)
  const guard = captured.ensureCurrent
  guard()
  const [authority, credential] = await Promise.all([
    peerStore.getWorkspaceAuthority(captured.workspaceId), peerStore.getWorkspaceCredential(captured.workspaceId),
  ])
  guard()
  const trustedScopeAuthority = (authority ?? credential)?.scopeAuthoritySnapshot ??
    captured.reader.invitationScopeAuthority?.(captured.workspaceId)
  if (!trustedScopeAuthority) throw new Error("Peer history requires an independently admitted signed scope authority")
  const personId = captured.tincanban.getCurrentProfile()?.identity.personId ?? ""
  const { basis: previous, owned: ownedPrevious } = await previousVerifiedBasis(captured.workspaceId, personId, guard)
  let candidate: WasmVerifiedReceivedHistoryBaseline | undefined
  let retained = false
  try {
    candidate = await verifyIncomingBasis(captured, trustedScopeAuthority, previous)
    const ancestors = await preflightPeerHistoryAncestors({ workspaceId: captured.workspaceId, candidate, reader: captured.reader,
      trustedScopeAuthority, ensureCurrent: guard })
    const coverage = { proofs: new Map(), budget: new HistoryAncestorBudget(64 * 1024 * 1024) }
    const heads = await verifyLocalReceiveState(captured, candidate, ancestors, coverage)
    verifiedReceives.set(candidate, { ancestors, heads, coverage })
    retained = true
    return candidate
  } finally {
    if (!retained) candidate?.free()
    if (ownedPrevious) previous?.free()
  }
}

type PeerHistoryActivation = {
  workspaceId: string
  candidate: WasmVerifiedReceivedHistoryBaseline
  tincanban: HistorySnapshotReader
  ensureCurrent(): void
  beforeActivate?(): Promise<void>
  expectedPreviousBaselineId?: string | null
  retainInCache?: false
  reader?: PeerHistoryObjectReader
  archive?: { wire: WireHistoryBaseline; coversHeads(heads: string[]): Promise<boolean> }
}

/** Activate only after the containing workspace-set has passed all snapshot validation. */
export async function activatePeerBrowserHistoryBaseline(input: PeerHistoryActivation): Promise<void> {
  if (typeof window !== "undefined") throw new Error("Peer history activation requires a worker")
  const guard = input.ensureCurrent
  guard()
  if (!(input.candidate instanceof WasmVerifiedReceivedHistoryBaseline)) throw new Error("Peer history basis is not Native-verified")
  const payload = readPeerBaselinePayload(input.candidate)
  if (payload.workspaceId !== input.workspaceId) {
    throw new Error("Peer history basis belongs to another workspace")
  }
  const repository = createReceivedHistoryBaselineRepository(input.workspaceId, guard)
  const verified = verifiedReceives.get(input.candidate)
  const checkActivation = async () => {
    await input.beforeActivate?.()
    guard()
  }
  await defaultStorage.withWorkspaceTransaction(input.workspaceId, async transaction => {
    const active = await repository.readActive()
    guard()
    if (active?.baselineId === payload.baselineId) {
      if (!sameBytes(active.signedJson, input.candidate.originalJson())) throw new Error("Active history differs from the verified attestation")
      await checkActivation()
      await repository.retainVerifiedAncestors(input.candidate, verified?.ancestors)
      return
    }
    if (input.expectedPreviousBaselineId !== undefined && (active?.baselineId ?? null) !== input.expectedPreviousBaselineId) {
      throw new Error("History basis changed during workspace activation")
    }
    await assertActivationCoverage(input, payload, verified)
    const progress = await defaultStorage.historyProgressForRead(input.workspaceId)
    guard()
    if (progress.transitionId) throw new Error("Finish the current workspace history transition before receiving a peer baseline")
    const expected: StoredWorkspaceSnapshot | null = (await readWorkspaceBasisSnapshot(input.workspaceId)) ?? null
    await checkActivation()
    const stageId = await repository.stage(input.candidate, expected, input.archive?.wire, verified?.ancestors)
    await checkActivation()
    await repository.activate(stageId, input.candidate, transaction, verified?.coverage.proofs)
  })
  guard()
  if (input.retainInCache !== false) await defaultStorage.acceptVerifiedReceivedHistoryBaseline(input.candidate, guard)
}

async function assertActivationCoverage(input: PeerHistoryActivation, payload: PeerBaselinePayload, verified: VerifiedPeerReceive | undefined) {
  const local = await readLocalSnapshot(input.workspaceId, input.tincanban)
  const covered = new Set([...payload.sourceHeads, ...(verified?.heads ?? [])])
  const missing = local.heads.filter(head => !covered.has(head))
  if (!missing.length) return
  const matches = input.archive ? await input.archive.coversHeads(missing)
    : input.reader && verified && await coversPeerHeads({ reader: input.reader, ensureCurrent: input.ensureCurrent },
      input.candidate, payload, missing, verified.ancestors, verified.coverage)
  if (!matches) throw new Error("History baseline does not cover the current workspace head")
}
