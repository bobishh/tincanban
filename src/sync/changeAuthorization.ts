import * as Automerge from "@automerge/automerge/slim"
import { canonicalizeJson, publicKeyId, sha256Base64Url, type LocalProfile } from "../domain/identity"
import { signingEvidence, signWithContext } from "../domain/signingContext"
import type { WorkspaceDocumentV2, WorkspaceGrant, DeviceCertificate } from "../domain/model"
import { defaultProofStore } from "../domain/proofs"
import { peerStore, type WorkspaceAuthorityRecord, type WorkspaceMeshCredential } from "./peerStore"
import { type WorkspaceAuthority, type WorkspaceDeviceRevocation, type WorkspaceOwnershipTransfer,
  type WorkspaceSuccessionClaim } from "./meshRecords"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import { mergeAuthorizationRecords, putRecords, records, recordsForExport, type WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import type { IncomingAuthorizationBundle, WorkspaceAdmissionBase, WorkspaceAdmissionResult, WorkspaceWriteAuthorityEvidence } from "../product-replica"
import type { StoredCausalEvidence } from "../storageJournal"
import type { prepareRemoteCausalSource } from "./workspaceCausalSource"
import { defaultStorage } from "../storage"
import { meshTrace } from "./meshTrace"
import { admissionInputHash, hasOnlyStoredAdmissionProofs, matchesAdmissionCheckpoint,
  type WorkspaceAdmissionCheckpoint } from "./workspaceAdmissionCheckpoint"

import type { WorkspaceRole } from "../domain/permissions"
import { authorityValidationFingerprint, canonicalAuthorityJson, normalizeAuthorityDepartures, normalizeCertificateSets } from "./authorityFingerprint"
import type { WorkspaceSigningContextFactory } from "./workspaceSigning"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
export type { WorkspaceSigningContextFactory } from "./workspaceSigning"
export class WorkspaceChangeRejected extends Error {
  constructor(message: string) { super(message); this.name = "WorkspaceChangeRejected" }
}

type StoredWorkspaceAuthority = WorkspaceMeshCredential | WorkspaceAuthorityRecord

async function storedWorkspaceAuthority(workspaceId: string): Promise<{ authority: StoredWorkspaceAuthority | null; invalid: boolean }> {
  try {
    // Active transport credentials are replaceable connection state. Durable
    // authority records are the authorization source of truth, including
    // historical owner keys needed to validate an older legitimate grant.
    const authority = await peerStore.getWorkspaceAuthority(workspaceId)
    if (authority) return validateStoredAuthority(authority)
    return validateStoredAuthority(await peerStore.getWorkspaceCredential(workspaceId))
  } catch {
    return { authority: null, invalid: typeof indexedDB !== "undefined" }
  }
}

export { storedWorkspaceAuthority as readWorkspaceSigningAuthority }

/** Invalid durable authority is a read-only state, not permission to replay raw history. */
export async function workspaceAuthorityIsInvalid(workspaceId: string): Promise<boolean> {
  return (await storedWorkspaceAuthority(workspaceId)).invalid
}

async function validateStoredAuthority(authority: StoredWorkspaceAuthority | null): Promise<{ authority: StoredWorkspaceAuthority | null; invalid: boolean }> {
  if (!authority) return { authority: null, invalid: false }
  // Never treat historical keys as a repair path for a malformed current
  // authority. That would let a locally forged owner record retain editor
  // privileges through an older, valid owner grant.
  try {
    if (await publicKeyId(authority.ownerPublicKey) !== authority.ownerPersonId)
      return { authority: null, invalid: true }
    const scope = (authority as StoredWorkspaceAuthority & { scopeAuthoritySnapshot?: unknown }).scopeAuthoritySnapshot
    if (scope) {
      const validated = meshRustRuntime().state.validateScopeAuthority(scope, Date.now()) as {
        scopeId: string; controller: { personId: string; publicKey: string }
      }
      if (validated.scopeId !== authority.workspaceId || validated.controller.personId !== authority.ownerPersonId ||
        validated.controller.publicKey !== authority.ownerPublicKey) return { authority: null, invalid: true }
    }
  } catch {
    return { authority: null, invalid: true }
  }
  return { authority, invalid: false }
}

function uniqueCertificates(profile: Pick<LocalProfile, "certificate" | "identity">, certificates: DeviceCertificate[]) {
  const values = [profile.certificate, ...certificates].filter(certificate =>
    certificate?.payload?.personId === profile.identity.personId)
  return [...new Map(values.map(certificate => [certificate.signature, certificate])).values()].sort((a, b) => a.signature.localeCompare(b.signature))
}

export async function recordGenesisAuthority(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  signingContext?: WorkspaceSigningContextFactory): Promise<Authorization[]> {
  profile = capturedWorkspaceSigner(profile)
  const { context, requireCurrent } = await resolveWorkspaceSigningContext(doc, profile, "scope-genesis", "scopeId", signingContext)
  const creator = { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
    certificates: signingEvidence(context).certificates }
  const payload = meshRustRuntime().state.planScopeGenesis({ scopeId: doc.id,
    documentOwnerPersonId: doc.ownerPersonId, creator }) as {
    kind: "scope-genesis"; version: 1; scopeId: string; creator: typeof creator; controlEpoch: 1
  }
  if (typeof indexedDB === "undefined") {
    // CLI/unit hosts still need the exact genesis changes signed into their
    // local journal; skipping proofs would make causal replay erase the seed
    // workspace when it builds the first authorized projection.
    const hashes = Automerge.getChangesMetaSince(doc, []).map(change => change.hash)
    return hashes.length ? authorizeLocalChanges(doc, profile, hashes, signingContext) : []
  }
  const genesis = await signWithContext(context, payload)
  await requireCurrent()
  const scopeAuthoritySnapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const validated = meshRustRuntime().state.validateScopeAuthority(scopeAuthoritySnapshot, Date.now()) as {
    scopeId: string; controller: { personId: string }
  }
  if (validated.scopeId !== doc.id || validated.controller.personId !== profile.identity.personId)
    throw new Error("Invalid workspace genesis authority")
  const authority: WorkspaceAuthorityRecord & { scopeAuthoritySnapshot: typeof scopeAuthoritySnapshot } = {
    version: 1, workspaceId: doc.id, genesisOwnerPersonId: profile.identity.personId,
    ownerPersonId: profile.identity.personId, ownerPublicKey: profile.identity.publicKey,
    ownerCertificates: creator.certificates, epoch: 1,
    updatedAt: new Date().toISOString(), catalog: {}, scopeAuthoritySnapshot,
  }
  await defaultStorage.withWorkspaceAuthorityMutation(doc.id,
    context => context.write(() => peerStore.putWorkspaceAuthority(authority)))
  const hashes = Automerge.getChangesMetaSince(doc, []).map(change => change.hash)
  return hashes.length ? authorizeLocalChanges(doc, profile, hashes, signingContext) : []
}

type Authorization = WorkspaceChangeAuthorization

type AccessProfile = Pick<LocalProfile, "identity" | "device" | "certificate">

export async function workspaceRole(doc: WorkspaceDocumentV2, profile: AccessProfile,
  currentAuthority?: Awaited<ReturnType<typeof storedWorkspaceAuthority>>): Promise<WorkspaceRole> {
  // Signing already read and validated this exact authority within the same guard.
  // Role policy still checks live evidence and its post-await authority fingerprint.
  const stored = currentAuthority ?? await storedWorkspaceAuthority(doc.id)
  if (stored.invalid) {
    traceWorkspaceAccess(doc, profile, stored.authority, "visitor", "invalid")
    return "visitor"
  }
  const authority = stored.authority
  const genesisOwner = authorities(authority).find(owner => owner.personId === doc.ownerPersonId)
  if (!authority && typeof indexedDB === "undefined" && doc.ownerPersonId === profile.identity.personId) {
    const root = { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: [profile.certificate] }
    return decideWorkspaceRole(doc, profile, {
      version: 1, workspaceId: doc.id, genesisOwnerPersonId: root.personId,
      ownerPersonId: root.personId, ownerPublicKey: root.publicKey,
      ownerCertificates: root.certificates, ownerHistory: [], epoch: 1,
      updatedAt: new Date().toISOString(), catalog: {},
    }, root)
  }
  if (!authority || !genesisOwner) {
    traceWorkspaceAccess(doc, profile, authority, "visitor", "missing")
    return "visitor"
  }
  try {
    const role = await decideWorkspaceRole(doc, profile, authority, genesisOwner)
    traceWorkspaceAccess(doc, profile, authority, role, "valid")
    return role
  } catch (error) {
    traceWorkspaceAccess(doc, profile, authority, "unavailable", "error", error)
    throw error
  }
}

/** Diagnostics are uncommon; keep their classifier and payload out of startup JS. */
function traceWorkspaceAccess(doc: WorkspaceDocumentV2, profile: AccessProfile, authority: StoredWorkspaceAuthority | null,
  role: WorkspaceRole | "unavailable", validation: "valid" | "invalid" | "missing" | "error", error?: unknown) {
  if (typeof window === "undefined" || !window.location.search.includes("syncTrace=1")) return
  void import("./workspaceAccessTrace").then(({ traceWorkspaceAccessSnapshot }) =>
    traceWorkspaceAccessSnapshot(doc, profile, authority, role, validation, error)).catch(() => {})
}

/** Immutable grant identity embedded in each newly authored editor change. */
export async function localChangeAuthorityGrantHash(workspaceId: string, personId: string, allowVisitorProfile = false): Promise<string | undefined> {
  if (typeof indexedDB === "undefined") return undefined
  const stored = await storedWorkspaceAuthority(workspaceId)
  const authority = stored.authority
  if (stored.invalid) throw new Error("Workspace authority is unavailable")
  if (!authority) throw new Error("Workspace authority is unavailable")
  if (authority.ownerPersonId === personId) return undefined
  const grant = authority.localGrant as WorkspaceGrant | undefined
  if (!grant || grant.payload.workspaceId !== workspaceId || grant.payload.personId !== personId ||
    (grant.payload.role !== "editor" && !(allowVisitorProfile && grant.payload.role === "visitor"))) {
    throw new Error(allowVisitorProfile ? "Workspace profile grant is unavailable" : "Workspace editor grant is unavailable")
  }
  return sha256Base64Url(new TextEncoder().encode(canonicalizeJson(grant)))
}

async function decideWorkspaceRole(doc: WorkspaceDocumentV2, profile: AccessProfile, authority: StoredWorkspaceAuthority,
  genesisOwner: WorkspaceAuthority): Promise<WorkspaceRole> {
  const catalog = authority.catalog as {
    ownershipTransfers?: WorkspaceOwnershipTransfer[]
    successionClaims?: WorkspaceSuccessionClaim[]
    revocations?: unknown[]
    deviceRevocations?: WorkspaceDeviceRevocation[]
    departures?: Array<{ record: unknown; authority: WorkspaceAuthority }>
  } | undefined
  const localCertificates = await readAccessCertificates(profile)
  const role = await (await import("./workspaceAccess")).decideAccess(doc as Automerge.Doc<WorkspaceDocumentV2>, {
    snapshot: {
      workspaceId: doc.id, genesisOwner, genesisEpoch: 1,
      expectedCurrentOwner: { personId: authority.ownerPersonId, publicKey: authority.ownerPublicKey,
        certificates: authority.ownerCertificates as DeviceCertificate[] },
      ownershipTransfers: catalog?.ownershipTransfers ?? [], successionClaims: catalog?.successionClaims ?? [],
      revocations: catalog?.revocations ?? [],
      deviceRevocations: (catalog?.deviceRevocations ?? []).map(value => ({ record: value.record, signer: value.authority })),
      departures: catalog?.departures ?? [],
    },
    identity: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: localCertificates },
    deviceId: profile.device.deviceId,
    grant: authority.localGrant as WorkspaceGrant | undefined,
    departures: catalog?.departures ?? [],
    legacyAuthorityEvidence: (catalog as { breakGlassClaims?: unknown[] } | undefined)?.breakGlassClaims ?? [],
  })
  await assertCurrentAccessAuthority(doc.id, authority)
  return role
}

async function readAccessCertificates(profile: AccessProfile) {
  const signer = typeof window === "undefined" ? profile.certificate : undefined
  return uniqueCertificates(profile, await defaultProofStore.listCertificates(signer).catch(() => []))
}

async function assertCurrentAccessAuthority(workspaceId: string, authority: StoredWorkspaceAuthority) {
  if (typeof indexedDB === "undefined") return
  if (authorityValidationFingerprint((await storedWorkspaceAuthority(workspaceId)).authority) !== authorityValidationFingerprint(authority))
    throw new Error("Workspace authority changed during access validation. Retry.")
}

export async function effectiveWorkspaceOwner(workspaceId: string, genesisOwnerPersonId: string) {
  if (typeof indexedDB === "undefined") return genesisOwnerPersonId
  return (await storedWorkspaceAuthority(workspaceId)).authority?.ownerPersonId ?? genesisOwnerPersonId
}

export async function workspaceWritesBlocked(workspaceId: string) {
  if (typeof indexedDB === "undefined") return false
  const stored = await storedWorkspaceAuthority(workspaceId)
  if (stored.invalid) throw new Error("Workspace authority could not be verified")
  return Boolean(stored.authority && meshRustRuntime().state.hasAuthorityConflict(stored.authority))
}

function authorities(credential: StoredWorkspaceAuthority | null) {
  if (!credential) return []
  return [{ personId: credential.ownerPersonId, publicKey: credential.ownerPublicKey,
    certificates: credential.ownerCertificates as DeviceCertificate[] },
  ...((credential.ownerHistory ?? []) as WorkspaceAuthority[])]
}

export async function prepareLocalChangeAuthorizations(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile, hashes: string[],
  signingContext?: WorkspaceSigningContextFactory, accessBasis?: Automerge.Doc<WorkspaceDocumentV2>) {
  profile = capturedWorkspaceSigner(profile)
  hashes = hashes.slice()
  const credential = typeof indexedDB === "undefined" ? undefined : (await storedWorkspaceAuthority(doc.id)).authority
  if (typeof indexedDB !== "undefined" && !credential) throw new Error("Workspace authority is unavailable. Import this board as a new board.")
  const ownerPersonId = credential?.ownerPersonId ?? doc.ownerPersonId
  const { context, requireCurrent } = await resolveWorkspaceSigningContext(signingAccessDocument(doc, hashes, accessBasis), profile,
    "workspace-changes", "workspaceId", signingContext)
  const certificates = signingEvidence(context).certificates
  const signed = await signWithContext(context, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: doc.id, hashes,
    personId: profile.identity.personId, deviceId: profile.device.deviceId,
  })
  await requireCurrent()
  return [{ signed, publicKey: profile.identity.publicKey, certificates,
    ...(profile.identity.personId !== ownerPersonId ? { grant: credential?.localGrant as WorkspaceGrant } : {}),
    ownerPublicKey: credential?.ownerPublicKey ?? profile.identity.publicKey,
    ownerCertificates: credential?.ownerCertificates as DeviceCertificate[] ?? certificates,
  }] satisfies Authorization[]
}

/** A local command checks access at its dependencies; admission separately checks its new transition. */
function signingAccessDocument(doc: Automerge.Doc<WorkspaceDocumentV2>, hashes: string[],
  accessBasis?: Automerge.Doc<WorkspaceDocumentV2>) {
  const singleHead = hashes.length === 1 && Automerge.getHeads(doc).includes(hashes[0]!)
  if (!singleHead && !accessBasis) return doc
  const bytes = singleHead ? Automerge.getBackend(doc).getChangeByHash(hashes[0]!) : undefined
  const deps = bytes && Automerge.decodeChange(bytes).deps
  if (accessBasis) {
    // The immutable command input already represents these dependencies. Reuse
    // it only for the exact causal basis; materializing a full historical view
    // here otherwise makes one-card writes scale with every description.
    if (accessBasis.id !== doc.id || !deps ||
        deps.slice().sort().join() !== Automerge.getHeads(accessBasis).sort().join()) {
      throw new Error("Workspace signing access basis does not match change dependencies")
    }
    return accessBasis
  }
  return deps?.length ? Automerge.view(doc, deps) : doc
}

/** Keep authorization policy in its lazy signing chunk; authority readers stay owned here. */
async function resolveWorkspaceSigningContext(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile, purpose: string,
  scopeField: string, factory?: WorkspaceSigningContextFactory) {
  const { workspaceSigningContext } = await import("./workspaceSigning")
  return workspaceSigningContext(doc, profile, purpose, scopeField, factory, {
    readAuthority: () => storedWorkspaceAuthority(doc.id),
    authorityFingerprint: authorityValidationFingerprint,
    workspaceRole: (target, signer) => workspaceRole(target, signer),
  })
}

function capturedWorkspaceSigner(profile: LocalProfile): LocalProfile {
  return { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
    certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } }
}

export async function authorizeLocalChanges(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile, hashes: string[],
  signingContext?: WorkspaceSigningContextFactory) {
  const authorizations = await prepareLocalChangeAuthorizations(doc, profile, hashes, signingContext)
  await putRecords(doc.id, authorizations)
  return authorizations
}
export async function exportAuthorizations(bytes: Uint8Array) {
  const { inspectDocument } = await import("./workspaceDocumentWorkerClient")
  const { id } = await inspectDocument({ kind: "metadata", bytes })
  return records(id)
}

/**
 * Carries signed write proofs with the authority evidence Rust needs to admit
 * them. The receiver verifies this evidence before it uses any of it and does
 * not store it as a side effect of validation.
 */
export async function exportAuthorizationBundle(bytes: Uint8Array, knownProfile?: LocalProfile): Promise<Extract<IncomingAuthorizationBundle, { version: 1 }>> {
  const { inspectDocument } = await import("./workspaceDocumentWorkerClient")
  const document = await inspectDocument({ kind: "metadata", bytes })
  return exportDocumentAuthorizationBundle(document, knownProfile)
}

export async function exportDocumentAuthorizationBundle(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  knownProfile?: Pick<LocalProfile, "identity" | "certificate">): Promise<{
  version: 1; records: WorkspaceChangeAuthorization[]; authority: WorkspaceWriteAuthorityEvidence
}> {
  const { authority: evidence } = await localWorkspaceAdmissionAuthority(doc, knownProfile)
  return { version: 1, records: await recordsForExport(doc.id), authority: evidence }
}

/** Current authority only; ordinary local commands never export historical proofs. */
export async function localWorkspaceAdmissionAuthority(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  knownProfile?: Pick<LocalProfile, "identity" | "certificate">) {
  const stored = await storedWorkspaceAuthority(doc.id)
  if (stored.invalid) throw new Error("Workspace authority could not be verified")
  let authority = stored.authority
  if (!authority && typeof indexedDB === "undefined" && knownProfile?.identity.personId === doc.ownerPersonId) {
    authority = {
      version: 1, workspaceId: doc.id, genesisOwnerPersonId: knownProfile.identity.personId,
      ownerPersonId: knownProfile.identity.personId, ownerPublicKey: knownProfile.identity.publicKey,
      ownerCertificates: uniqueCertificates(knownProfile, await defaultProofStore.listCertificates()),
      epoch: 1, updatedAt: new Date().toISOString(), catalog: {},
    }
  }
  const evidence = workspaceWriteAuthorityEvidence(doc, authority)
  if (!evidence) throw new Error("Workspace authority is unavailable for write authorization")
  // Bind evidence and fingerprint to one verified read. Callers recheck the
  // current authority before reuse or commit instead of mixing two snapshots.
  const credential = stored.authority
  if (credential && meshRustRuntime().state.hasAuthorityConflict(credential)) throw new Error("Workspace writes paused: conflicting ownership records")
  const credentialFingerprint = authorityValidationFingerprint(credential)
  return { authority: evidence, credentialFingerprint, fingerprint: canonicalAuthorityJson({ authority: evidence, credential: credentialFingerprint }) }
}

function workspaceWriteAuthorityEvidence(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">, authority: StoredWorkspaceAuthority | null): WorkspaceWriteAuthorityEvidence | undefined {
  if (!authority) return undefined
  const owners = authorities(authority)
  const genesisOwnerPersonId = authority.genesisOwnerPersonId ?? doc.ownerPersonId
  const genesisOwner = owners.find(owner => owner.personId === genesisOwnerPersonId)
  if (!genesisOwner) return undefined
  const catalog = authority.catalog as {
    ownershipTransfers?: WorkspaceOwnershipTransfer[]
    successionClaims?: WorkspaceSuccessionClaim[]
    revocations?: unknown[]
    deviceRevocations?: WorkspaceDeviceRevocation[]
    departures?: Array<{ record: unknown; authority: WorkspaceAuthority }>
    breakGlassClaims?: unknown[]
  } | undefined
  // A removed recovery path must never be silently treated as valid evidence.
  assertSupportedAuthorityCatalog(catalog)
  return {
    genesisOwner,
    genesisEpoch: 1,
    currentOwner: owners[0]!,
    currentEpoch: authority.epoch,
    ownershipTransfers: catalog?.ownershipTransfers ?? [],
    successionClaims: catalog?.successionClaims ?? [],
    revocations: catalog?.revocations ?? [],
    deviceRevocations: (catalog?.deviceRevocations ?? []).map(value => ({ record: value.record, signer: value.authority })),
    departures: catalog?.departures ?? [],
  }
}

function assertSupportedAuthorityCatalog(catalog: { breakGlassClaims?: unknown[] } | undefined): void {
  if ((catalog?.breakGlassClaims ?? []).length) throw new Error("Break-glass authority is unsupported")
}

async function incomingCredential(workspaceId: string): Promise<StoredWorkspaceAuthority | null> {
  try { return (await storedWorkspaceAuthority(workspaceId)).authority } catch (error) {
    if (typeof indexedDB === "undefined" && /IndexedDB is not available/i.test(error instanceof Error ? error.message : String(error))) return null
    throw error
  }
}

function authorizationBundle(raw: unknown): IncomingAuthorizationBundle {
  const bundle = raw as IncomingAuthorizationBundle
  if (!bundle || ![1, 2].includes(bundle.version) || !bundle.authority ||
    (bundle.version === 1 ? !Array.isArray(bundle.records) : !Array.isArray(bundle.pages))) {
    throw new Error("The peer needs an update: missing workspace authority evidence")
  }
  return bundle
}

export async function validateIncomingChanges(local: Automerge.Doc<WorkspaceDocumentV2> | undefined, remote: Automerge.Doc<WorkspaceDocumentV2>,
  raw: unknown, evidence?: StoredCausalEvidence): Promise<void> {
  await validateIncomingChangeAuthorizations(local, remote, raw, evidence)
}

/** Validation is deliberately side-effect free so callers can reject an entire
 * enrollment batch before a workspace, proof, or authority record is written. */
export async function validateIncomingChangeAuthorizations(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>, raw: unknown, evidence?: StoredCausalEvidence): Promise<Authorization[]> {
  const result = local ? await evaluateIncomingWorkspaceAdmission(local, remote, raw, [], undefined, evidence)
    : await importIncomingWorkspaceHistory(remote, raw)
  return result.verifiedAuthorizations
}

/** Admit remote history using the exact locally verified base when available. */
export async function evaluateIncomingWorkspaceAdmission(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>, raw: unknown, priorEvidenceRecords: Authorization[] = [],
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline, storedEvidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }): Promise<WorkspaceAdmissionResult & { rawBytes: Uint8Array; credentialFingerprint: string; admissionCheckpoint?: WorkspaceAdmissionCheckpoint }> {
  const [{ evaluateReceivedWorkspace }, context] = await Promise.all([import("./workspaceAdmissionReuse"),
    workspaceAdmissionContext(local ?? remote, raw, priorEvidenceRecords, Boolean(local), undefined, receivedBasis)])
  return evaluateReceivedWorkspace(local, remote, context, () => incomingCredential(remote.id), receivedBasis, storedEvidence, localBase)
}

/** Admit a board that has no local history. Callers check absence within the storage transaction. */
export async function importIncomingWorkspaceHistory(remote: Automerge.Doc<WorkspaceDocumentV2>, raw: unknown,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline) {
  const [{ importReceivedWorkspace }, context] = await Promise.all([import("./workspaceAdmissionReuse"),
    workspaceAdmissionContext(remote, raw, [], false, undefined, receivedBasis)])
  return importReceivedWorkspace(undefined, remote, context, () => incomingCredential(remote.id), receivedBasis)
}

/** Reclassify saved raw evidence without opening its full document in the UI. */
export async function recoverStoredWorkspaceAdmission(workspaceId: string, bytes: Uint8Array, raw: unknown,
  priorEvidenceRecords: Authorization[], receivedBasis?: WasmVerifiedReceivedHistoryBaseline, evidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }) {
  const { inspectDocument } = await import("./workspaceDocumentWorkerClient")
  const document = await inspectDocument({ kind: "stored-admission-metadata", bytes })
  if (document.id !== workspaceId) throw new Error("Stored evidence belongs to a different workspace")
  return admitPreparedHistory({ ...document, rawBytes: bytes }, raw, priorEvidenceRecords, receivedBasis, evidence, localBase)
}

/** The worker-prepared union must extend an already verified admission frontier. */
export function evaluatePreparedWorkspaceAdmission(source: ReturnType<typeof prepareRemoteCausalSource>, raw: unknown,
  priorEvidenceRecords: Authorization[], receivedBasis?: WasmVerifiedReceivedHistoryBaseline, evidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }) {
  return admitPreparedHistory(source, raw, priorEvidenceRecords, receivedBasis, evidence, localBase)
}

async function admitPreparedHistory(
  document: Omit<ReturnType<typeof prepareRemoteCausalSource>, "incomingHashes"> & { incomingHashes?: string[] },
  raw: unknown, priorEvidenceRecords: Authorization[], receivedBasis?: WasmVerifiedReceivedHistoryBaseline, evidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }) {
  const { admitStoredWorkspaceEvidence } = await import("./workspaceAdmissionReuse")
  const context = await workspaceAdmissionContext(document, raw, priorEvidenceRecords, true, undefined, receivedBasis)
  return admitStoredWorkspaceEvidence(document.id, document.rawBytes, document.heads,
    context, () => incomingCredential(document.id), receivedBasis, evidence, localBase, document.incomingHashes)
}

/**
 * The incoming document is the frontier already committed for this board.
 * Heads are read from the loaded documents. The checkpoint, not the packet,
 * supplies the admitted classification. A new proof, a different frontier,
 * or a stale checkpoint requires tail admission or separate recovery.
 */
export async function durableAdmittedFrontierCredential(local: Automerge.Doc<WorkspaceDocumentV2>,
  remote: Automerge.Doc<WorkspaceDocumentV2>, authorization: unknown, evidence: StoredCausalEvidence | null | undefined,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline): Promise<string | undefined> {
  const checkpoint = evidence?.admissionCheckpoint
  const miss = (reason: string) => {
    meshTrace("workspace.admission.frontier-miss", { workspaceId: local.id, reason })
    return undefined
  }
  if (!evidence || !checkpoint || checkpoint.incremental || !evidence.authorizationEvidence)
    return miss(checkpoint?.incremental ? "incremental-checkpoint" : "missing-checkpoint")
  const localHeads = Automerge.getHeads(local).sort().join()
  if (localHeads !== Automerge.getHeads(remote).sort().join()) return miss("remote-frontier-differs")
  if (localHeads !== checkpoint.projectionHeads.join()) return miss("checkpoint-frontier-differs")
  const bundle = authorizationBundle(authorization)
  if (!hasOnlyStoredAdmissionProofs(bundle.version === 1 ? bundle.records : bundle.pages.flat(), evidence.authorizationEvidence))
    return miss("new-packet-proof")
  return await currentStoredAdmissionCredential(local, Automerge.getHeads(local), evidence, authorization, undefined, receivedBasis) ??
    miss("checkpoint-context-differs")
}

/** Reuse only a locally committed projection, never an incoming snapshot's marker. */
export async function storedWorkspaceAdmissionIsCurrent(doc: Automerge.Doc<WorkspaceDocumentV2>,
  evidence: StoredCausalEvidence, authorization: unknown, savedRecords?: Authorization[],
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline): Promise<boolean> {
  return storedWorkspaceAdmissionSourceIsCurrent(doc, Automerge.getHeads(doc), evidence, authorization, savedRecords, receivedBasis)
}

export async function storedWorkspaceAdmissionSourceIsCurrent(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  heads: string[], evidence: StoredCausalEvidence, authorization: unknown, savedRecords?: Authorization[],
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline): Promise<boolean> {
  return (await currentStoredAdmissionCredential(doc, heads, evidence, authorization, savedRecords, receivedBasis)) !== undefined
}

async function currentStoredAdmissionCredential(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  heads: string[], evidence: StoredCausalEvidence,
  authorization: unknown, savedRecords?: Authorization[], receivedBasis?: WasmVerifiedReceivedHistoryBaseline): Promise<string | undefined> {
  if (!evidence.admissionCheckpoint || evidence.admissionCheckpoint.incremental) return
  const { context, frozenCredential } = await workspaceAdmissionContext(doc, authorization,
    (evidence.authorizationEvidence ?? []) as Authorization[], true, savedRecords, receivedBasis)
  const matches = await matchesAdmissionCheckpoint(evidence.admissionCheckpoint,
    await admissionInputHash(evidence.bytes, context), heads, evidence.decisions)
  if (matches && authorityValidationFingerprint(await incomingCredential(doc.id)) === frozenCredential) return frozenCredential
}

async function workspaceAdmissionContext(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">, raw: unknown,
  priorEvidenceRecords: Authorization[], hasLocal: boolean, savedRecords?: Authorization[],
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline) {
  const credential = await incomingCredential(doc.id)
  if (credential && meshRustRuntime().state.hasAuthorityConflict(credential)) throw new Error("Workspace writes paused: conflicting ownership records")
  const unnormalizedBundle = authorizationBundle(raw)
  const bundle = { ...unnormalizedBundle, authority: normalizeCertificateSets(normalizeAuthorityDepartures(unnormalizedBundle.authority)) }
  const frozenCredential = authorityValidationFingerprint(credential)
  const knownAuthority = normalizeCertificateSets(hasLocal ? workspaceWriteAuthorityEvidence(doc, credential) ?? null : null)
  const rawRecords = (bundle.version === 1 ? bundle.records : bundle.pages.flat()) as Authorization[]
  const allRecords = mergeAuthorizationRecords([...savedRecords ?? await records(doc.id), ...priorEvidenceRecords], rawRecords)
  const combinedBundle = { version: 1, records: allRecords, authority: bundle.authority } satisfies IncomingAuthorizationBundle
  const basisId = receivedHistoryBasisIdentity(receivedBasis)?.baselineId ?? null
  return { credential, frozenCredential, knownAuthority, combinedBundle,
    context: { workspaceId: doc.id, authorization: combinedBundle, knownAuthority, credential: frozenCredential, basisId } }
}

export type IncomingWorkspaceAdmissionContext = Awaited<ReturnType<typeof workspaceAdmissionContext>>

export { authorityValidationFingerprint } from "./authorityFingerprint"

/** Persists only proofs that a completed admission has already verified. */
async function persistIncomingChangeAuthorizations(workspaceId: string, verified: unknown[]): Promise<boolean> {
  return putRecords(workspaceId, verified as Authorization[])
}

/** @deprecated Use validateIncomingChangeAuthorizations then persistIncomingChangeAuthorizations. */
export async function validateIncomingChangesWithProofStatus(local: Automerge.Doc<WorkspaceDocumentV2> | undefined, remote: Automerge.Doc<WorkspaceDocumentV2>,
  raw: unknown, evidence?: StoredCausalEvidence): Promise<boolean> {
  return persistIncomingChangeAuthorizations(remote.id, await validateIncomingChangeAuthorizations(local, remote, raw, evidence))
}
