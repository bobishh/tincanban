import { captureIdentityProfile, canonicalizeJson } from "../domain/identity"
import { signingEvidence } from "../domain/signingContext"
import { defaultProofStore } from "../domain/proofs"
import { resolveLocalSigningContext } from "../domain/localSigningContext"
import type { useTincanban } from "../state"
import { stateRuntime } from "../stateContext"
import { assertWorkspaceWritesAllowed } from "../stateWorkspaceWriteGuard"
import { defaultStorage } from "../storage"
import { exportDocumentAuthorizationBundle, localWorkspaceAdmissionAuthority, workspaceRole } from "./changeAuthorization"
import { verifyHistoryCheckpoint } from "./peerHistoryArchiveClient"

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
export async function prepareWorkspaceHistorySource(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, transitionId: string, ensureCurrent: () => void | Promise<void>) {
  const { doc, bytes, authorization } = await loadCaptureSource(tincanban, workspaceId, profile, ensureCurrent)
  const source = nativeSource(workspaceId, bytes, authorization)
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
  for (let attempt = 0; attempt < 2; attempt++) {
    await stateRuntime.reconcilePromise
    const source = await readCaptureSource(tincanban, workspaceId, profile, ensureCurrent)
    if (source) return source
  }
  throw new Error("The board changed during history preparation. Try again.")
}

async function readCaptureSource(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, ensureCurrent: () => void | Promise<void>) {
  const doc = tincanban.getActiveDoc()
  await ensureCurrent()
  if (doc?.id !== workspaceId || await workspaceRole(doc, profile) !== "owner") {
    throw new Error("Only the current workspace owner may compact its history")
  }
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  const bytes = await tincanban.readWorkspaceBytes(workspaceId)
  await ensureCurrent()
  const admitted = await checkpointAdmissionReady(tincanban, workspaceId, bytes)
  const isCapturedRevisionCurrent = async () => await defaultStorage.readWorkspaceRevision(workspaceId) === revision &&
    tincanban.getActiveDoc() === doc && !stateRuntime.reconcilePromise
  if (!await isCapturedRevisionCurrent()) return
  if (!admitted) {
    throw new Error("Workspace history has unresolved or unadmitted changes")
  }
  const authorization = await exportDocumentAuthorizationBundle(doc, profile)
  if (!await isCapturedRevisionCurrent()) return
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
  authorization: Awaited<ReturnType<typeof exportDocumentAuthorizationBundle>>): NativeHistorySource {
  const { authority } = authorization
  return { records: authorization.records.map(recordForNative), snapshot: { workspaceId, genesisOwner: authority.genesisOwner,
    genesisEpoch: authority.genesisEpoch, expectedCurrentOwner: authority.currentOwner, document: bytes,
    ownershipTransfers: authority.ownershipTransfers, successionClaims: authority.successionClaims,
    revocations: authority.revocations, deviceRevocations: authority.deviceRevocations, departures: authority.departures }, nowMs: Date.now() }
}

function captureAuthorityGuard(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: ReturnType<typeof captureProfile>, doc: NonNullable<ReturnType<ReturnType<typeof useTincanban>["getActiveDoc"]>>,
  ensureCurrent: () => void | Promise<void>) {
  return async () => {
    await ensureCurrent()
    if (tincanban.getActiveDoc() !== doc || doc.id !== workspaceId || await workspaceRole(doc, profile) !== "owner") {
      throw new Error("Workspace ownership changed during history capture")
    }
    const current = await localWorkspaceAdmissionAuthority(doc, profile)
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
  const ownerPersonId = profile.identity.personId
  const active = tincanban.getActiveDoc()
  const activeBoard = active?.id === workspaceId ? active : null
  if (activeBoard && activeBoard.ownerPersonId !== ownerPersonId) return false
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  if (revision && blockedCheckpointRevisions.get(workspaceId) === revision) return false
  try { await assertWorkspaceWritesAllowed(workspaceId) } catch { return false }
  const result = await verifyHistoryCheckpoint({ workspaceId, ownerPersonId, checkStoredOwner: !activeBoard, bytes })
  if (result === "covered") {
    try { await assertWorkspaceWritesAllowed(workspaceId) } catch { return false }
  }
  if (await defaultStorage.readWorkspaceRevision(workspaceId) !== revision) return false
  if (result === "incomplete") rememberBlockedRevision(workspaceId, revision)
  return result === "covered" && checkpointContextCurrent(tincanban, workspaceId, profile, activeBoard)
}

// Cache only a durable refusal. Transient write barriers and positive checks must run again.
function rememberBlockedRevision(workspaceId: string, revision?: string) {
  if (!revision) return
  blockedCheckpointRevisions.delete(workspaceId)
  blockedCheckpointRevisions.set(workspaceId, revision)
  if (blockedCheckpointRevisions.size > 8) blockedCheckpointRevisions.delete(blockedCheckpointRevisions.keys().next().value!)
}

function checkpointContextCurrent(tincanban: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: NonNullable<ReturnType<ReturnType<typeof useTincanban>["getCurrentProfile"]>>,
  activeBoard: ReturnType<ReturnType<typeof useTincanban>["getActiveDoc"]>) {
  const currentProfile = tincanban.getCurrentProfile()
  const active = tincanban.getActiveDoc()
  return checkpointRuntimeReady(tincanban) && currentProfile?.identity.personId === profile.identity.personId &&
    currentProfile.device?.deviceId === profile.device?.deviceId && (!activeBoard || active === activeBoard) &&
    (active?.id !== workspaceId || active.ownerPersonId === profile.identity.personId)
}

function checkpointRuntimeReady(tincanban: ReturnType<typeof useTincanban>): boolean {
  return stateRuntime.ready.value && !stateRuntime.pendingWrites && !stateRuntime.batchSaveFailed && !stateRuntime.reconcilePromise &&
    !stateRuntime.reconcileRequested && !tincanban.causalReviewError.value
}
