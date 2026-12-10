import * as Automerge from "@automerge/automerge/slim"
import { canonicalizeJson } from "../domain/identity"
import { assertLearnedIdentityDeviceActive } from "../domain/identityAuthority"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { WorkspaceAdmissionBase, WorkspaceAdmissionInput, WorkspaceAdmissionResult, WorkspaceAdmissionSource, WorkspaceChangeAuthorization } from "../product-replica"
import type { StoredCausalEvidence } from "../storageJournal"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { receivedHistoryBasisIdentity } from "../product-replica/receivedHistoryBasisIdentity"
import { authorityValidationFingerprint } from "./authorityFingerprint"
import type { IncomingWorkspaceAdmissionContext } from "./changeAuthorization"
import { meshTrace } from "./meshTrace"
import { admissionInputHash, createAdmissionCheckpoint, matchesAdmissionCheckpoint,
  WorkspaceAdmissionFrontierUnavailable, type WorkspaceAdmissionCheckpoint } from "./workspaceAdmissionCheckpoint"

// Keep only the latest exact packet result in memory. Durable projection reuse
// uses the separate atomic admission checkpoint, never this network-input cache.
const recent = new Map<string, { key: string; result: WorkspaceAdmissionResult; rawBytes: Uint8Array; documentBytes: number }>()
const maxWorkspaces = 8
const maxDocumentBytes = 16 * 1024 * 1024
const estimatedDecisionBytes = 160

export function reusedWorkspaceAdmission(workspaceId: string, key: string): { result: WorkspaceAdmissionResult; rawBytes: Uint8Array } | undefined {
  const entry = recent.get(workspaceId)
  if (entry?.key !== key) return
  return { result: structuredClone(entry.result), rawBytes: entry.rawBytes.slice() }
}

export function rememberWorkspaceAdmission(workspaceId: string, key: string, result: WorkspaceAdmissionResult, rawBytes: Uint8Array): void {
  recent.delete(workspaceId)
  const documentBytes = rawBytes.byteLength + result.authorizedDocument.byteLength + result.decisions.length * estimatedDecisionBytes
  if (documentBytes > maxDocumentBytes) return
  let retainedBytes = [...recent.values()].reduce((sum, entry) => sum + entry.documentBytes, 0)
  for (const [oldest, entry] of recent) {
    if (recent.size < maxWorkspaces && retainedBytes + documentBytes <= maxDocumentBytes) break
    recent.delete(oldest)
    retainedBytes -= entry.documentBytes
  }
  recent.set(workspaceId, { key, result: structuredClone(result), rawBytes: rawBytes.slice(), documentBytes })
}

/** Open the admission saved for exactly this workspace, local revision and authority. */
export async function retainedAdmissionBase(heads: string[], evidence: StoredCausalEvidence | undefined,
  credentialFingerprint: string,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }): Promise<WorkspaceAdmissionBase | undefined> {
  if (localBase && localBase.credentialFingerprint === credentialFingerprint) return localBase
  const checkpoint = evidence?.admissionCheckpoint
  if (!evidence || !checkpoint?.admittedBase || checkpoint.incremental) return
  const retained = checkpoint.admittedBase
  const records = evidence.authorizationEvidence as WorkspaceAdmissionBase["records"] | undefined
  if (!records?.length) return
  const evidenceHash = await admissionInputHash(evidence.bytes, { authorityIdentity: retained.authorityIdentity, records })
  if (evidenceHash !== retained.evidenceHash ||
    !await matchesAdmissionCheckpoint(checkpoint, checkpoint.inputHash, checkpoint.projectionHeads, evidence.decisions)) return
  const fullyAdmitted = evidence.decisions.every(decision => decision.status.type === "admitted")
  if (fullyAdmitted) {
    if (canonicalizeJson([...heads].sort()) !== canonicalizeJson(checkpoint.projectionHeads)) return
    return { document: evidence.bytes, heads, decisions: evidence.decisions, records, authorityIdentity: retained.authorityIdentity }
  }
  const { inspectDocument } = await import("./workspaceDocumentWorkerClient")
  return inspectDocument({ kind: "admission-base", bytes: evidence.bytes, heads,
    projectionHeads: checkpoint.projectionHeads, decisions: evidence.decisions, records, authorityIdentity: retained.authorityIdentity })
}

export async function bindAdmittedBase(checkpoint: WorkspaceAdmissionCheckpoint, bytes: Uint8Array,
  records: WorkspaceAdmissionBase["records"], authorityIdentity: string | undefined) {
  if (!authorityIdentity) return checkpoint
  const evidenceHash = await admissionInputHash(bytes, { authorityIdentity, records })
  return { ...checkpoint, admittedBase: { authorityIdentity, evidenceHash } }
}

async function incomingAdmissionCheckpoint(bytes: Uint8Array, context: unknown, plan: WorkspaceAdmissionResult) {
  if (!plan.authorizedHeads || !plan.decisions) return
  const checkpoint = await createAdmissionCheckpoint(await admissionInputHash(bytes, context), plan.authorizedHeads, plan.decisions)
  return bindAdmittedBase(checkpoint, bytes, plan.verifiedAuthorizations, plan.authorityIdentity)
}

function rawAdmissionSnapshot(local: Automerge.Doc<WorkspaceDocumentV2> | undefined, remote: Automerge.Doc<WorkspaceDocumentV2>,
  base: WorkspaceAdmissionBase | undefined, heads: string[] | null) {
  if (!local || local === remote) return Automerge.save(remote)
  // A fully admitted local document has no hidden or pending changes to merge.
  if (base && heads && Automerge.hasHeads(remote, heads)) return Automerge.save(remote)
  const merged = Automerge.merge(Automerge.clone(local), remote)
  try { return Automerge.save(merged) }
  finally { Automerge.free(merged) }
}

export function incomingWorkspaceChangeHashes(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>): string[] {
  if (!local) return Automerge.getChangesMetaSince(remote, []).map(change => change.hash)
  const localSnapshot = atCurrentHeads(local) ? local : Automerge.clone(local)
  const remoteSnapshot = atCurrentHeads(remote) ? remote : Automerge.clone(remote)
  try {
    const localHeads = Automerge.getHeads(localSnapshot)
    if (Automerge.hasHeads(localSnapshot, Automerge.getHeads(remoteSnapshot))) return []
    if (Automerge.hasHeads(remoteSnapshot, localHeads)) return Automerge.getChangesMetaSince(remoteSnapshot, localHeads).map(change => change.hash)
    // Use the same backend difference that Automerge.merge applies.
    return Automerge.getBackend(localSnapshot).getChangesAdded(Automerge.getBackend(remoteSnapshot))
      .map(change => Automerge.decodeChange(change).hash)
  } finally {
    if (localSnapshot !== local) Automerge.free(localSnapshot)
    if (remoteSnapshot !== remote) Automerge.free(remoteSnapshot)
  }
}

function atCurrentHeads(doc: Automerge.Doc<WorkspaceDocumentV2>) {
  return Automerge.getHeads(doc).sort().join() === Automerge.getBackend(doc).getHeads().sort().join()
}

/** A learned Identity revocation applies to newly received commands before reusable admission results. */
async function guardNewChangesAgainstLearnedIdentityRevocations(hashes: string[], authorizations: WorkspaceChangeAuthorization[]) {
  const incomingHashes = new Set(hashes)
  const devicesByPerson = new Map<string, Set<string>>()
  for (const authorization of authorizations) {
    const { personId, deviceId, hashes } = authorization.signed.payload
    if (!hashes.some(hash => incomingHashes.has(hash))) continue
    const devices = devicesByPerson.get(personId) ?? new Set<string>()
    devices.add(deviceId)
    devicesByPerson.set(personId, devices)
  }
  const learned: Record<string, { digest: string | null; devices: string[] }> = {}
  for (const [personId, devices] of [...devicesByPerson.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    let digest: string | null = null
    for (const deviceId of [...devices].sort()) {
      const current = await assertLearnedIdentityDeviceActive(personId, deviceId)
      if (digest !== null && current !== digest) throw new Error("Identity authority changed during workspace admission")
      digest = current
    }
    learned[personId] = { digest, devices: [...devices].sort() }
  }
  return learned
}

async function assertLearnedIdentityAuthoritiesUnchanged(
  learned: Record<string, { digest: string | null; devices: string[] }>): Promise<void> {
  for (const [personId, authority] of Object.entries(learned)) {
    for (const deviceId of authority.devices) {
      const current = await assertLearnedIdentityDeviceActive(personId, deviceId)
      if (current !== authority.digest) throw new Error("Identity authority changed during workspace admission")
    }
  }
}

function traceAdmissionAuthority(workspaceId: string, credential: { epoch: number } | null,
  currentCredential: { epoch: number } | null, frozenCredential: string, startedAt: number, plan: WorkspaceAdmissionResult): void {
  const changedFields = authorityChangedFields(credential, currentCredential)
  if (authorityValidationFingerprint(currentCredential) !== frozenCredential ||
    (currentCredential && meshRustRuntime().state.hasAuthorityConflict(currentCredential))) {
    meshTrace("workspace.admission.authority-changed", { workspaceId,
      elapsedMs: Math.round(performance.now() - startedAt), changedFields,
      previousEpoch: credential?.epoch ?? null, currentEpoch: currentCredential?.epoch ?? null }, "warn")
    throw new Error("Workspace authority changed during validation. Retry synchronization.")
  }
  meshTrace(changedFields.length ? "workspace.admission.authority-refreshed" : "workspace.admission.completed", {
    workspaceId, elapsedMs: Math.round(performance.now() - startedAt), changedFields,
    admitted: plan.admittedHashes?.length ?? 0, pending: plan.pendingHashes?.length ?? 0,
    quarantined: plan.quarantinedHashes?.length ?? 0,
  })
}

function authorityChangedFields(before: object | null, after: object | null): string[] {
  const left = (before ?? {}) as Record<string, unknown>
  const right = (after ?? {}) as Record<string, unknown>
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
    .filter(key => canonicalizeJson(left[key] ?? null) !== canonicalizeJson(right[key] ?? null))
}

export function evaluateReceivedWorkspace(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>, admission: IncomingWorkspaceAdmissionContext,
  readCredential: () => Promise<IncomingWorkspaceAdmissionContext["credential"]>,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline, storedEvidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }) {
  return checkWorkspaceAdmission(local, remote, admission, readCredential, receivedBasis, admitWorkspaceTail, storedEvidence, localBase)
}

async function admitWorkspaceTail(source: WorkspaceAdmissionSource, frontier: WorkspaceAdmissionInput["history"] | undefined) {
  if (!frontier) throw new WorkspaceAdmissionFrontierUnavailable()
  return (await import("./workspaceAdmissionClient")).runWorkspaceAdmission({ ...source, history: frontier })
}

/** Used for the first import and the separate recovery of an unavailable local frontier. */
export function importReceivedWorkspace(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>, admission: IncomingWorkspaceAdmissionContext,
  readCredential: () => Promise<IncomingWorkspaceAdmissionContext["credential"]>,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline) {
  return checkWorkspaceAdmission(local, remote, admission, readCredential, receivedBasis, admitImportedWorkspace)
}

async function admitImportedWorkspace(source: WorkspaceAdmissionSource, frontier: WorkspaceAdmissionInput["history"] | undefined) {
  if (frontier) return admitWorkspaceTail(source, frontier)
  return (await import("./workspaceAdmissionClient")).runWorkspaceInitialImport(source)
}

export async function admitStoredWorkspaceEvidence(workspaceId: string, rawBytes: Uint8Array, heads: string[],
  admission: IncomingWorkspaceAdmissionContext, readCredential: () => Promise<IncomingWorkspaceAdmissionContext["credential"]>,
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline, storedEvidence?: StoredCausalEvidence,
  localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }, incomingHashes?: string[]) {
  const { credential, frozenCredential, combinedBundle, knownAuthority, context } = admission
  const learned = incomingHashes && await guardNewChangesAgainstLearnedIdentityRevocations(incomingHashes, combinedBundle.records)
  const startedAt = performance.now()
  meshTrace("workspace.admission.started", { workspaceId, epoch: credential?.epoch ?? null })
  const base = await retainedAdmissionBase(heads, storedEvidence, frozenCredential, localBase)
  const frontier = verifiedAdmissionFrontier(base, receivedBasis)
  const source = { workspaceId, remote: rawBytes, receivedBasis, authorization: combinedBundle, knownAuthority, now: Date.now() }
  const plan = incomingHashes ? await admitWorkspaceTail(source, frontier)
    : await admitImportedWorkspace(source, frontier).catch(error => {
      if (!base || !(error instanceof WorkspaceAdmissionFrontierUnavailable)) throw error
      return admitImportedWorkspace(source, verifiedAdmissionFrontier(undefined, receivedBasis))
    })
  traceCheckedAdmission(workspaceId, startedAt, plan, false, Boolean(base))
  const checkpoint = await incomingAdmissionCheckpoint(rawBytes, context, plan)
  traceAdmissionAuthority(workspaceId, credential, await readCredential(), frozenCredential, startedAt, plan)
  if (learned) await assertLearnedIdentityAuthoritiesUnchanged(learned)
  return admittedEvidence(plan, rawBytes, frozenCredential, checkpoint)
}

async function checkWorkspaceAdmission(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>,
  { credential, frozenCredential, knownAuthority, combinedBundle, context }: IncomingWorkspaceAdmissionContext,
  readCredential: () => Promise<IncomingWorkspaceAdmissionContext["credential"]>,
  receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined, evaluate: typeof admitWorkspaceTail,
  storedEvidence?: StoredCausalEvidence, localBase?: WorkspaceAdmissionBase & { credentialFingerprint: string }) {
  const learnedIdentityAuthorities = await guardNewChangesAgainstLearnedIdentityRevocations(incomingWorkspaceChangeHashes(local, remote), combinedBundle.records)
  const startedAt = performance.now()
  meshTrace("workspace.admission.started", { workspaceId: remote.id, epoch: credential?.epoch ?? null })
  // Heads identify the exact documents. A repeated check can skip building their raw union.
  const sourceHeads = { remote: Automerge.getHeads(remote).sort(), local: local && local !== remote ? Automerge.getHeads(local).sort() : null }
  const reuseKey = localAdmissionCacheKey(local, remote, { sourceHeads, ...context,
    receivedBasis: receivedHistoryBasisIdentity(receivedBasis), learnedIdentityAuthorities })
  const reused = reuseKey ? reusedWorkspaceAdmission(remote.id, reuseKey) : undefined
  const base = await retainedAdmissionBase(sourceHeads.local ?? sourceHeads.remote, storedEvidence, frozenCredential, localBase)
  const rawBytes = reused?.rawBytes ?? rawAdmissionSnapshot(local, remote, base, sourceHeads.local)
  // Causal admission uses signed change-time authority, not receiver wall time.
  const source = { workspaceId: remote.id, receivedBasis, remote: rawBytes, authorization: combinedBundle, knownAuthority, now: Date.now() }
  const frontier = verifiedAdmissionFrontier(base, receivedBasis)
  if (!frontier && evaluate === admitWorkspaceTail) throw new WorkspaceAdmissionFrontierUnavailable()
  const plan = reused?.result ?? await evaluate(source, frontier)
  traceCheckedAdmission(remote.id, startedAt, plan, Boolean(reused), Boolean(base))
  const admissionCheckpoint = await incomingAdmissionCheckpoint(rawBytes, context, plan)
  // Authority may change while either policy computation or hashing yields.
  const currentCredential = await readCredential()
  traceAdmissionAuthority(remote.id, credential, currentCredential, frozenCredential, startedAt, plan)
  await assertLearnedIdentityAuthoritiesUnchanged(learnedIdentityAuthorities)
  if (reuseKey && !reused) rememberWorkspaceAdmission(remote.id, reuseKey, plan, rawBytes)
  return admittedEvidence(plan, rawBytes, frozenCredential, admissionCheckpoint)
}

function admittedEvidence(plan: WorkspaceAdmissionResult, rawBytes: Uint8Array, credentialFingerprint: string,
  admissionCheckpoint: WorkspaceAdmissionCheckpoint | undefined) {
  return { ...plan, authorizedDocument: plan.authorizedDocument.slice(), rawBytes, credentialFingerprint,
    admissionCheckpoint, authorizationEvidence: plan.verifiedAuthorizations }
}

function verifiedAdmissionFrontier(base: WorkspaceAdmissionBase | undefined,
  receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined): WorkspaceAdmissionInput["history"] | undefined {
  if (base) return { kind: "admitted", base }
  if (receivedBasis) return { kind: "basis", basis: receivedBasis }
}

function traceCheckedAdmission(workspaceId: string, startedAt: number, plan: WorkspaceAdmissionResult, reused: boolean, baseAvailable: boolean) {
  if (reused) meshTrace("workspace.admission.reused", { workspaceId, elapsedMs: Math.round(performance.now() - startedAt) })
  else if (plan.profile) meshTrace("workspace.admission.profile", { workspaceId, ...plan.profile, baseAvailable })
}

function localAdmissionCacheKey(local: Automerge.Doc<WorkspaceDocumentV2> | undefined,
  remote: Automerge.Doc<WorkspaceDocumentV2>, input: unknown): string | undefined {
  const maxChanges = maxDocumentBytes / estimatedDecisionBytes
  if (Automerge.stats(remote).numChanges > maxChanges || local && Automerge.stats(local).numChanges > maxChanges) return
  return canonicalizeJson(input)
}
