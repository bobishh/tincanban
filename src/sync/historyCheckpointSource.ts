import { load, free, getChangesMetaSince, getHeads } from "@automerge/automerge/slim"
import { WasmTincanbanAdmission, type WasmVerifiedHistoryArchiveCapture, type WasmVerifiedHistoryRebase,
  type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { captureIdentityProfile, canonicalizeJson } from "../domain/identity"
import { signingEvidence } from "../domain/signingContext"
import { workspaceEntityMap } from "../domain/model"
import { defaultProofStore } from "../domain/proofs"
import { resolveLocalSigningContext } from "../domain/localSigningContext"
import type { useTincanban } from "../state"
import { stateRuntime } from "../stateContext"
import { assertWorkspaceWritesAllowed } from "../stateWorkspaceWriteGuard"
import { defaultStorage } from "../storage"
import type { StoredCausalEvidence } from "../storageJournal"
import { exportAuthorizationBundle, localWorkspaceAdmissionAuthority, workspaceRole } from "./changeAuthorization"

export type HistoryCaptureSigner = { personId: string; deviceId: string; certificates: unknown[] }
export type NativeHistorySource = {
  records: unknown[]
  snapshot: {
    workspaceId: string
    genesisOwner: unknown
    genesisEpoch: number
    expectedCurrentOwner: unknown
    document: Uint8Array | number[]
    ownershipTransfers: unknown[]
    successionClaims: unknown[]
    revocations: unknown[]
    deviceRevocations: unknown[]
    departures: unknown[]
  }
  pendingChangeBytes?: Array<Uint8Array | number[]>
  nowMs: number
}

export class HistoryCaptureSourceChangedError extends Error {
  constructor(readonly baselineId: string) {
    super("The board changed during history capture. Sync and retry to archive the new changes.")
    this.name = "HistoryCaptureSourceChangedError"
  }
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}
export function nativeBaselinePayload(basis: WasmVerifiedReceivedHistoryBaseline | null | undefined): { baselineId?: unknown; historyEpoch?: unknown } | undefined {
  const envelope: unknown = basis?.envelope()
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return undefined
  const payload = (envelope as Record<string, unknown>).payload
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as { baselineId?: unknown; historyEpoch?: unknown } : undefined
}

function sourceControl(source: NativeHistorySource): Record<string, unknown> {
  const snapshot = source.snapshot
  return { workspaceId: snapshot.workspaceId, genesisOwner: structuredClone(snapshot.genesisOwner), genesisEpoch: snapshot.genesisEpoch,
    expectedCurrentOwner: structuredClone(snapshot.expectedCurrentOwner), ownershipTransfers: structuredClone(snapshot.ownershipTransfers),
    successionClaims: structuredClone(snapshot.successionClaims), revocations: structuredClone(snapshot.revocations),
    deviceRevocations: structuredClone(snapshot.deviceRevocations), departures: structuredClone(snapshot.departures) }
}

const encoder = new TextEncoder()
export function encodeHistorySource(source: NativeHistorySource) {
  return { controlJson: encoder.encode(canonicalizeJson(sourceControl(source))),
    authorizationJson: source.records.map(record => encoder.encode(canonicalizeJson(record))) }
}

export function prepareNativeCapture(source: NativeHistorySource, signer: HistoryCaptureSigner,
  previous: WasmVerifiedReceivedHistoryBaseline | null,
  transitionId: string, controlJson: Uint8Array, authorizationJson: Uint8Array[]) {
  const previousPayload = nativeBaselinePayload(previous), previousBaselineId = previousPayload?.baselineId ?? null
  if (previous && (typeof previousBaselineId !== "string" || !Number.isSafeInteger(previousPayload?.historyEpoch))) throw new Error("Previous history baseline does not match its Native-verified basis")
  const historyEpoch = previous ? (previousPayload!.historyEpoch as number) + 1 : 1
  const preparation = previous
    ? WasmTincanbanAdmission.prepareWorkspaceHistoryFromBasis(source, signer, previous)
    : WasmTincanbanAdmission.prepareWorkspaceHistory(source, signer)
  let capture: WasmVerifiedHistoryArchiveCapture | undefined
  try {
    capture = preparation.captureOriginals(historyEpoch, controlJson, authorizationJson, workspaceEntityMap) as WasmVerifiedHistoryArchiveCapture
    return { capture, rebase: capture.rebase(historyEpoch, transitionId) as WasmVerifiedHistoryRebase }
  } catch (error) {
    capture?.free()
    throw error
  } finally { preparation.free() }
}

export async function prepareWorkspaceHistorySource(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, transitionId: string, ensureCurrent: () => void | Promise<void>) {
  const { doc, bytes, authorization } = await loadCaptureSource(tincanban, workspaceId, profile, ensureCurrent)
  const source = nativeSource(workspaceId, bytes, authorization)
  await requireAdmittedWorkspaceEvidence(workspaceId, ensureCurrent)
  const certificates = [...authorization.authority.currentOwner.certificates,
    ...await defaultProofStore.listCertificates()].filter(certificate => certificate.payload.personId === profile.identity.personId)
  const currentAuthority = captureAuthorityGuard(tincanban, workspaceId, profile, doc, ensureCurrent)
  const resolveSigningContext = (binding: Record<string, string | number>) => resolveLocalSigningContext(profile, "workspace-history-baseline",
    binding, { certificates, currentAuthority, ensureCurrent, domain: "MESH-HISTORY/1", expiresAt: Date.now() + 60_000 })
  const preparationSigner = await resolveSigningContext({ workspaceId, transitionId })
  const signer = { personId: profile.identity.personId, deviceId: profile.device.deviceId, certificates: signingEvidence(preparationSigner).certificates }
  return { source, signer, bytes, resolveSigningContext }
}

export function captureProfile(tincanban: ReturnType<typeof useTincanban>) {
  const profile = tincanban.getCurrentProfile()
  if (!profile) throw new Error("Current identity is unavailable for history capture")
  return captureIdentityProfile(profile)
}

async function loadCaptureSource(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, ensureCurrent: () => void | Promise<void>) {
  const doc = await tincanban.readWorkspaceDoc(workspaceId)
  await ensureCurrent()
  if (tincanban.getActiveDoc()?.id !== workspaceId || await workspaceRole(doc, profile) !== "owner") {
    throw new Error("Only the current workspace owner may compact its history")
  }
  const bytes = await tincanban.readWorkspaceBytes(workspaceId)
  await ensureCurrent()
  if (!await checkpointAdmissionReady(tincanban, workspaceId, bytes)) {
    throw new Error("Workspace history has unresolved or unadmitted changes")
  }
  const authorization = await exportAuthorizationBundle(bytes, profile)
  await ensureCurrent()
  if (authorization.authority.currentOwner.personId !== profile.identity.personId) {
    throw new Error("Workspace owner changed during history capture")
  }
  return { doc, bytes, authorization }
}

function recordForNative(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("History source authorization is malformed")
  const record = value as Record<string, unknown>
  if (!Object.hasOwn(record, "signed") || typeof record.publicKey !== "string" || !Array.isArray(record.certificates)) {
    throw new Error("History source authorization is incomplete")
  }
  return { signed: structuredClone(record.signed), publicKey: record.publicKey,
    certificates: structuredClone(record.certificates), grant: structuredClone(record.grant ?? null),
    ...(record.automationOperation == null ? {} : { automationOperation: structuredClone(record.automationOperation) }) }
}

function nativeSource(workspaceId: string, bytes: Uint8Array,
  authorization: Awaited<ReturnType<typeof exportAuthorizationBundle>>): NativeHistorySource {
  const { authority } = authorization
  return { records: authorization.records.map(recordForNative), snapshot: { workspaceId, genesisOwner: authority.genesisOwner,
    genesisEpoch: authority.genesisEpoch, expectedCurrentOwner: authority.currentOwner, document: bytes,
    ownershipTransfers: authority.ownershipTransfers, successionClaims: authority.successionClaims,
    revocations: authority.revocations, deviceRevocations: authority.deviceRevocations, departures: authority.departures }, nowMs: Date.now() }
}

async function requireAdmittedWorkspaceEvidence(workspaceId: string, ensureCurrent: () => void | Promise<void>): Promise<void> {
  const evidence = await defaultStorage.loadCausalEvidence(workspaceId)
  await ensureCurrent()
  if (evidence?.decisions.some(decision => decision.status.type !== "admitted")) {
    throw new Error("Workspace history contains changes that require review before compaction")
  }
}

function captureAuthorityGuard(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, doc: Awaited<ReturnType<ReturnType<typeof useTincanban>["readWorkspaceDoc"]>>,
  ensureCurrent: () => void | Promise<void>) {
  return async () => {
    await ensureCurrent()
    const currentDoc = await tincanban.readWorkspaceDoc(workspaceId)
    if (tincanban.getActiveDoc() !== doc || tincanban.getActiveDoc()?.id !== workspaceId ||
        currentDoc.ownerPersonId !== doc.ownerPersonId || await workspaceRole(currentDoc, profile) !== "owner") {
      throw new Error("Workspace ownership changed during history capture")
    }
    const current = await localWorkspaceAdmissionAuthority(currentDoc, profile)
    await ensureCurrent()
    return canonicalizeJson([current.fingerprint, current.authority.currentEpoch])
  }
}

const blockedCheckpointRevisions = new Map<string, string>()

/** Fail closed: presentation/dismissal never turns quarantined raw history into safe retention deletion. */
export async function checkpointAdmissionReady(tincanban: ReturnType<typeof useTincanban>, workspaceId: string, bytes?: Uint8Array): Promise<boolean> {
  if (!checkpointRuntimeReady(tincanban)) return false
  const profile = tincanban.getCurrentProfile()
  if (!profile) return false
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  if (revision && blockedCheckpointRevisions.get(workspaceId) === revision) return false
  if ((await tincanban.readWorkspaceDoc(workspaceId)).ownerPersonId !== profile.identity.personId) return false
  try { await assertWorkspaceWritesAllowed(workspaceId) } catch { return false }
  const evidence = await readCompleteCheckpointEvidence(workspaceId, revision)
  return evidence ? checkpointCoversRawHistory(evidence, workspaceId, profile.identity.personId, bytes) : false
}

async function readCompleteCheckpointEvidence(workspaceId: string, revision?: string) {
  const evidence = await defaultStorage.loadCausalEvidence(workspaceId)
  if (evidence?.decisions.length && evidence.decisions.every(decision => decision.status.type === "admitted")) return evidence
  // Cache only a durable refusal. Transient write barriers and positive checks must run again.
  if (revision && revision === await defaultStorage.readWorkspaceRevision(workspaceId)) {
    blockedCheckpointRevisions.delete(workspaceId)
    blockedCheckpointRevisions.set(workspaceId, revision)
    if (blockedCheckpointRevisions.size > 8) blockedCheckpointRevisions.delete(blockedCheckpointRevisions.keys().next().value!)
  }
}

function checkpointCoversRawHistory(evidence: StoredCausalEvidence, workspaceId: string, ownerPersonId: string, bytes?: Uint8Array) {
  const raw = load<{ id: string; ownerPersonId: string }>(evidence.bytes)
  let snapshot: ReturnType<typeof load> | undefined
  try {
    snapshot = bytes ? load(bytes) : undefined
    const admitted = new Set(evidence.decisions.map(decision => decision.hash))
    const history = getChangesMetaSince(raw, [])
    return raw.id === workspaceId && raw.ownerPersonId === ownerPersonId && history.length === admitted.size &&
      history.every(change => admitted.has(change.hash)) && (!snapshot || getHeads(snapshot).sort().join() === getHeads(raw).sort().join())
  } finally { free(raw); if (snapshot) free(snapshot) }
}

function checkpointRuntimeReady(tincanban: ReturnType<typeof useTincanban>): boolean {
  return stateRuntime.ready.value && !stateRuntime.pendingWrites && !stateRuntime.batchSaveFailed && !stateRuntime.reconcilePromise &&
    !stateRuntime.reconcileRequested && !tincanban.causalReviewError.value
}
