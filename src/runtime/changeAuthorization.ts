import * as Automerge from "@automerge/automerge/slim"
import { canonicalizeJson, sha256Base64Url, type LocalProfile } from "../domain/identity"
import { signingEvidence, signWithContext } from "../domain/signingContext"
import type { WorkspaceDocumentV2, WorkspaceGrant, DeviceCertificate } from "../domain/model"
import { defaultProofStore } from "../domain/proofs"
import { peerStore, type WorkspaceAuthorityRecord } from "../app/peer/peerStore"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import type { WorkspaceChangeAuthorization } from "../product-replica/workspaceAuthorizationRecords"
import type { IncomingAuthorizationBundle, WorkspaceWriteAuthorityEvidence } from "../product-replica"
import { defaultStorage } from "../storage"

import type { WorkspaceRole } from "../domain/permissions"
import { authorityValidationFingerprint, canonicalAuthorityJson } from "./authorityFingerprint"
import type { WorkspaceSigningContextFactory } from "../app/peer/workspaceSigning"
import { readWorkspaceSigningAuthority, workspaceAuthorityEvidence, type StoredWorkspaceAuthority } from "../app/peer/workspaceSigningAuthority"
export { readWorkspaceSigningAuthority, workspaceAuthorityIsInvalid } from "../app/peer/workspaceSigningAuthority"
export type { WorkspaceSigningContextFactory } from "../app/peer/workspaceSigning"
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
  return hashes.length ? prepareLocalChangeAuthorizations(doc, profile, hashes, signingContext) : []
}

type Authorization = WorkspaceChangeAuthorization

type AccessProfile = Pick<LocalProfile, "identity" | "device" | "certificate">

export async function inspectStoredWorkspaceAccess(workspaceId: string, profile: AccessProfile, authorityFingerprint?: string) {
  if (typeof window === "undefined") {
    const saved = await defaultStorage.loadWorkspaceDoc(workspaceId)
    if (!saved) return null
    try {
      const authority = await readWorkspaceSigningAuthority(workspaceId)
      if (authorityFingerprint !== undefined &&
          (authority.invalid || authorityValidationFingerprint(authority.authority) !== authorityFingerprint)) {
        throw new Error("Workspace signing authority changed")
      }
      return { role: await workspaceRole(saved.doc, profile, authority), heads: saved.heads,
        ownerPersonId: authority.authority?.ownerPersonId ?? saved.doc.ownerPersonId }
    } finally { Automerge.free(saved.doc) }
  }
  throw new Error("Workspace access inspection requires a worker")
}

export async function workspaceRole(doc: WorkspaceDocumentV2, profile: AccessProfile,
  currentAuthority?: Awaited<ReturnType<typeof readWorkspaceSigningAuthority>>): Promise<WorkspaceRole> {
  // Signing already read and validated this exact authority within the same guard.
  // Role policy still checks live evidence and its post-await authority fingerprint.
  const stored = currentAuthority ?? await readWorkspaceSigningAuthority(doc.id)
  if (stored.invalid) {
    traceWorkspaceAccess(doc, profile, stored.authority, "visitor", "invalid")
    return "visitor"
  }
  const { authority } = stored
  try {
    const evidence = workspaceAuthorityEvidence(authority, doc.ownerPersonId)
    if (!authority || !evidence) {
      traceWorkspaceAccess(doc, profile, authority, "visitor", "missing")
      return "visitor"
    }
    const role = await decideWorkspaceRole(doc, profile, authority, evidence)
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
  void import("../diagnostics/workspaceAccessTrace").then(({ traceWorkspaceAccessSnapshot }) =>
    traceWorkspaceAccessSnapshot(doc, profile, authority, role, validation, error)).catch(() => {})
}

/** Immutable grant identity embedded in each newly authored editor change. */
export async function localChangeAuthorityGrantHash(workspaceId: string, personId: string, allowVisitorProfile = false): Promise<string | undefined> {
  const stored = await readWorkspaceSigningAuthority(workspaceId)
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
  evidence: WorkspaceWriteAuthorityEvidence): Promise<WorkspaceRole> {
  const { currentOwner, genesisOwner, genesisEpoch, ownershipTransfers, successionClaims, revocations, deviceRevocations, departures } = evidence
  const localCertificates = await readAccessCertificates(profile)
  const role = await (await import("./workspaceAccess")).decideAccess(doc as Automerge.Doc<WorkspaceDocumentV2>, {
    snapshot: { workspaceId: doc.id, expectedCurrentOwner: currentOwner, genesisOwner, genesisEpoch,
      ownershipTransfers, successionClaims, revocations, deviceRevocations, departures },
    identity: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: localCertificates },
    deviceId: profile.device.deviceId,
    grant: authority.localGrant as WorkspaceGrant | undefined,
    departures,
  })
  await assertCurrentAccessAuthority(doc.id, authority)
  return role
}

async function readAccessCertificates(profile: AccessProfile) {
  const signer = typeof window === "undefined" ? profile.certificate : undefined
  return uniqueCertificates(profile, await defaultProofStore.listCertificates(signer).catch(() => []))
}

async function assertCurrentAccessAuthority(workspaceId: string, authority: StoredWorkspaceAuthority) {
  if (authorityValidationFingerprint((await readWorkspaceSigningAuthority(workspaceId)).authority) !== authorityValidationFingerprint(authority))
    throw new Error("Workspace authority changed during access validation. Retry.")
}

export async function effectiveWorkspaceOwner(workspaceId: string, genesisOwnerPersonId: string) {
  return (await readWorkspaceSigningAuthority(workspaceId)).authority?.ownerPersonId ?? genesisOwnerPersonId
}

export async function workspaceWritesBlocked(workspaceId: string) {
  const stored = await readWorkspaceSigningAuthority(workspaceId)
  if (stored.invalid) throw new Error("Workspace authority could not be verified")
  return Boolean(stored.authority && meshRustRuntime().state.hasAuthorityConflict(stored.authority))
}

export async function prepareLocalChangeAuthorizations(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile, hashes: string[],
  signingContext?: WorkspaceSigningContextFactory, accessBasis?: Automerge.Doc<WorkspaceDocumentV2>) {
  profile = capturedWorkspaceSigner(profile)
  hashes = hashes.slice()
  const { authority: credential } = await readWorkspaceSigningAuthority(doc.id)
  if (!credential) throw new Error("Workspace authority is unavailable. Import this board as a new board.")
  const { context, requireCurrent } = await resolveWorkspaceSigningContext(signingAccessDocument(doc, hashes, accessBasis), profile,
    "workspace-changes", "workspaceId", signingContext)
  const certificates = signingEvidence(context).certificates
  const signed = await signWithContext(context, {
    kind: "workspace-changes" as const, version: 1 as const, workspaceId: doc.id, hashes,
    personId: profile.identity.personId, deviceId: profile.device.deviceId,
  })
  await requireCurrent()
  return [{ signed, publicKey: profile.identity.publicKey, certificates,
    ...(profile.identity.personId !== credential.ownerPersonId ? { grant: credential.localGrant as WorkspaceGrant } : {}),
    ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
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
  const { workspaceSigningContext } = await import("../app/peer/workspaceSigning")
  return workspaceSigningContext(doc, profile, purpose, scopeField, factory, {
    readAuthority: () => readWorkspaceSigningAuthority(doc.id),
    authorityFingerprint: authorityValidationFingerprint,
    workspaceRole,
  })
}

function capturedWorkspaceSigner(profile: LocalProfile): LocalProfile {
  return { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
    certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } }
}

/**
 * Carries signed write proofs with the authority evidence Rust needs to admit
 * them. The receiver verifies this evidence before it uses any of it and does
 * not store it as a side effect of validation.
 */
export async function exportAuthorizationBundle(bytes: Uint8Array): Promise<Extract<IncomingAuthorizationBundle, { version: 1 }>> {
  const { inspectDocument } = await import("./workspaceDocumentWorkerClient")
  const doc = await inspectDocument({ kind: "metadata", bytes })
  const { authority: evidence } = await localWorkspaceAdmissionAuthority(doc)
  const { readWorkspaceEngineAuthorizations } = await import("./workspaceEngineCheckpoint")
  const retained = await readWorkspaceEngineAuthorizations(doc.id, evidence.currentOwner)
  if (!retained) throw new Error("Workspace authorization export requires an engine checkpoint")
  return { version: 1, records: retained, authority: evidence }
}

/** Current authority only; ordinary local commands never export historical proofs. */
export async function localWorkspaceAdmissionAuthority(doc: Pick<WorkspaceDocumentV2, "id" | "ownerPersonId">,
  currentAuthority?: Awaited<ReturnType<typeof readWorkspaceSigningAuthority>>) {
  const stored = currentAuthority ?? await readWorkspaceSigningAuthority(doc.id)
  if (stored.invalid) throw new Error("Workspace authority could not be verified")
  const credential = stored.authority
  const evidence = workspaceAuthorityEvidence(credential, credential?.genesisOwnerPersonId ?? doc.ownerPersonId)
  if (!evidence) throw new Error("Workspace authority is unavailable for write authorization")
  // Bind evidence and fingerprint to one verified read. Callers recheck the
  // current authority before reuse or commit instead of mixing two snapshots.
  if (credential && meshRustRuntime().state.hasAuthorityConflict(credential)) throw new Error("Workspace writes paused: conflicting ownership records")
  const credentialFingerprint = authorityValidationFingerprint(credential)
  return { authority: evidence, archiveAuthority: credential?.scopeAuthoritySnapshot, credentialFingerprint,
    fingerprint: canonicalAuthorityJson({ authority: evidence, credential: credentialFingerprint }) }
}

export function workspaceAuthoritySnapshot(workspaceId: string,
  authority: Awaited<ReturnType<typeof localWorkspaceAdmissionAuthority>>["authority"], document: number[] = []) {
  const { currentOwner, currentEpoch, ...controls } = authority
  return { currentEpoch, snapshot: { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document } }
}

export { authorityValidationFingerprint } from "./authorityFingerprint"
