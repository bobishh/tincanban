import * as Automerge from "@automerge/automerge/slim"
import { canonicalizeJson } from "../domain/identityCrypto"
import { receivedHistoryBasisIdentity } from "./receivedHistoryBasisIdentity"
import { WasmIdentityCrypto, WasmTincanbanAdmission, WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { RustStateCore } from "@meta-uber/mesh-replication/runtime"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { assertWorkspaceEntityTransitions, assertWorkspaceRootTransition, assertWorkspaceTransition } from "../domain/permissions"
import type { WorkspaceAuthority, WorkspaceOwnershipTransfer, WorkspaceSuccessionClaim } from "@meta-uber/mesh-workspace"
import { admissionProofIdentity, authorityCertificateEvidence, orderedDeviceCertificates, restoreVerifiedWireRecords, retainsOwnerProofCertificates,
  type WorkspaceChangeAuthorization } from "./workspaceAuthorizationRecords"
import { workspaceEntitiesAtHeads } from "../crdtHistory"
import { explainWorkspaceBoundaryFailure } from "./workspaceBoundaryDiagnostic"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"

export type WorkspaceWriteAuthorityEvidence = {
  genesisOwner: WorkspaceAuthority
  genesisEpoch: number
  currentOwner: WorkspaceAuthority
  currentEpoch: number
  ownershipTransfers: WorkspaceOwnershipTransfer[]
  successionClaims: WorkspaceSuccessionClaim[]
  revocations: unknown[]
  deviceRevocations: Array<{ record: unknown; signer: WorkspaceAuthority }>
  departures: Array<{ record: unknown; authority: WorkspaceAuthority }>
}

export type IncomingAuthorizationBundle =
  | { version: 1; records: unknown[]; authority: WorkspaceWriteAuthorityEvidence }
  | { version: 2; pages: unknown[][]; authority: WorkspaceWriteAuthorityEvidence }

export type WorkspaceAdmissionSource = {
  workspaceId: string
  receivedBasis?: WasmVerifiedReceivedHistoryBaseline
  local?: Uint8Array
  remote: Uint8Array
  authorization: IncomingAuthorizationBundle
  knownAuthority: WorkspaceWriteAuthorityEvidence | null
  now: number
}

export type WorkspaceAdmissionInput = WorkspaceAdmissionSource & {
  history: { kind: "admitted"; base: WorkspaceAdmissionBase } | { kind: "basis"; basis: WasmVerifiedReceivedHistoryBaseline }
}

export type WorkspaceAdmissionBase = {
  document: Uint8Array
  heads: string[]
  decisions: WorkspaceAdmissionResult["decisions"]
  records: WorkspaceChangeAuthorization[]
  authorityIdentity: string
}

export type WorkspaceAdmissionResult = {
  profile?: WorkspaceAdmissionProfile
  authorityIdentity?: string
  neededHashes: string[]
  admittedHashes: string[]
  verifiedAuthorizations: WorkspaceChangeAuthorization[]
  authorizationEvidence: WorkspaceChangeAuthorization[]
  quarantinedHashes: string[]
  pendingHashes: string[]
  decisions: Array<{ hash: string; status: CausalAdmissionStatus }>
  authorizedDocument: Uint8Array
  authorizedHeads: string[]
}

type WorkspaceAdmissionProfile = {
  loadMs: number; prepareMs: number; policyMs: number; indexMs: number; transitionsMs: number; resultMs: number
  changeCount: number; proofCount: number; snapshotBytes: number; operationCount: number
  reusedChanges: number; evaluatedChanges: number
}

type CausalAdmissionStatus =
  | { type: "admitted"; role: "owner" | "editor" | "visitor" | "automation" }
  | { type: "quarantined" | "pending"; reason: string }

type AdmissionPolicy = Pick<RustStateCore, "authorizationRecordPages" | "prepareWriteEvidence"> &
  Partial<Pick<RustStateCore, "admitWorkspaceChangeAuthorizations"> & Pick<typeof WasmTincanbanAdmission, "evaluateCausalAdmissionFromFrontier">>
export type AdmissionPlan = {
  decisions: Array<{ hash: string; status: CausalAdmissionStatus }>
  verifiedAuthorizations: WorkspaceChangeAuthorization[]
  authorizedDocument: number[] | Uint8Array
}

type CheckedTail = { baseHeads: string[]; evaluatedChanges: number; reusedChanges: number }
type AdmissionEvaluator = (authority: WorkspaceWriteAuthorityEvidence, input: Parameters<typeof extendAdmission>[2],
  document: Automerge.Doc<WorkspaceDocumentV2>) =>
  { plan: AdmissionPlan; extension?: CheckedTail }

/** The ordinary entry point accepts an already verified history frontier. */
export function computeWorkspaceAdmission(input: WorkspaceAdmissionInput, policy: AdmissionPolicy): WorkspaceAdmissionResult {
  const source = sourceAtFrontier(input)
  return runWorkspaceAdmissionPolicy(source, policy,
    (authority, raw, document) => evaluateTail(input.history, policy, authority, raw, document), input.history.kind === "admitted" ? input.history.base : undefined)
}

export function computeWorkspaceDocumentAdmission(input: Omit<WorkspaceAdmissionInput, "local" | "remote">,
  policy: AdmissionPolicy, document: Automerge.Doc<WorkspaceDocumentV2>): WorkspaceAdmissionResult {
  const source = sourceAtFrontier(input)
  return admitWorkspaceDocument(source, policy, document,
    (authority, raw, document) => evaluateTail(input.history, policy, authority, raw, document), input.history.kind === "admitted" ? input.history.base : undefined)
}

function sourceAtFrontier<T extends { history: WorkspaceAdmissionInput["history"]; receivedBasis?: WasmVerifiedReceivedHistoryBaseline }>(input: T) {
  return input.history.kind === "basis" ? { ...input, receivedBasis: input.history.basis } : input
}

/** Shared loading and application-transition checks used by the two policy entry points. */
export function runWorkspaceAdmissionPolicy(input: WorkspaceAdmissionSource, policy: AdmissionPolicy,
  evaluate: AdmissionEvaluator, retained?: WorkspaceAdmissionBase): WorkspaceAdmissionResult {
  const started = performance.now()
  const remote = Automerge.load<WorkspaceDocumentV2>(input.remote)
  let local: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    local = input.local ? Automerge.load<WorkspaceDocumentV2>(input.local) : undefined
    if (remote.id !== input.workspaceId || (local && local.id !== input.workspaceId)) throw new Error("Admission workspace mismatch")
    return admitDocuments(input, policy, local, remote, evaluate, performance.now() - started, retained)
  } finally {
    if (local) Automerge.free(local)
    Automerge.free(remote)
  }
}

function admitWorkspaceDocument(input: Omit<WorkspaceAdmissionSource, "local" | "remote">,
  policy: AdmissionPolicy, document: Automerge.Doc<WorkspaceDocumentV2>, evaluate: AdmissionEvaluator, retained?: WorkspaceAdmissionBase): WorkspaceAdmissionResult {
  if (document.id !== input.workspaceId) throw new Error("Admission workspace mismatch")
  return admitDocuments(input, policy, undefined, document, evaluate, 0, retained)
}

/** Only a private local command may extend this already fully admitted base. */
export function extendAutomationAdmission(input: {
  base: Automerge.Doc<WorkspaceDocumentV2>; document: Automerge.Doc<WorkspaceDocumentV2>
  authorization: WorkspaceChangeAuthorization; authority: WorkspaceWriteAuthorityEvidence; previous: WorkspaceAdmissionResult
}, policy: Pick<typeof WasmTincanbanAdmission, "validateAuthoredAutomationChange">): WorkspaceAdmissionResult {
  const { base, document, authorization, authority, previous } = input
  if (base.id !== document.id || previous.pendingHashes.length || previous.quarantinedHashes.length ||
    canonicalizeJson([...previous.authorizedHeads].sort()) !== canonicalizeJson(Automerge.getHeads(base).sort())) {
    throw new Error("Local Automation command requires its exact admitted base")
  }
  const bytes = Automerge.save(document)
  // An owned Automerge command advances its backend. Keep the pre-command
  // admitted bytes rather than saving an older proxy of that advanced backend.
  const admitted = policy.validateAuthoredAutomationChange(previous.authorizedDocument, { records: [authorization],
    snapshot: admissionSnapshot(document.id, authority, bytes), nowMs: Date.now() }) as { hash: string; role: "automation" }
  const decisions = [...previous.decisions, { hash: admitted.hash, status: { type: "admitted" as const, role: admitted.role } }]
  return { authorityIdentity: previous.authorityIdentity, neededHashes: [...previous.neededHashes, admitted.hash], admittedHashes: [...previous.admittedHashes, admitted.hash],
    decisions, verifiedAuthorizations: [...previous.verifiedAuthorizations, authorization],
    authorizationEvidence: [...previous.authorizationEvidence, authorization], quarantinedHashes: [], pendingHashes: [],
    authorizedDocument: bytes, authorizedHeads: Automerge.getHeads(document) }
}

function admissionSnapshot(workspaceId: string, authority: WorkspaceWriteAuthorityEvidence, bytes: Uint8Array) {
  return { workspaceId, genesisOwner: authority.genesisOwner, genesisEpoch: authority.genesisEpoch,
    expectedCurrentOwner: authority.currentOwner, document: bytes, ownershipTransfers: authority.ownershipTransfers,
    successionClaims: authority.successionClaims, revocations: authority.revocations, deviceRevocations: authority.deviceRevocations,
    departures: authority.departures }
}

export function admissionAuthorityIdentity(authority: WorkspaceWriteAuthorityEvidence): string {
  const withSortedCertificates = (owner: WorkspaceWriteAuthorityEvidence["currentOwner"]) => ({
    ...owner, certificates: orderedDeviceCertificates(owner.certificates),
  })
  return canonicalizeJson({ ...authority, currentOwner: withSortedCertificates(authority.currentOwner),
    genesisOwner: withSortedCertificates(authority.genesisOwner) })
}

type ControlBoundary = { payload?: { workspaceHeads?: string[]; epoch?: number } }

function addedControls<T>(previous: T[], current: T[]): T[] | undefined {
  const before = new Set(previous.map(canonicalizeJson))
  const after = new Set(current.map(canonicalizeJson))
  if ([...before].some(control => !after.has(control))) return
  return current.filter(control => !before.has(canonicalizeJson(control)))
}

/** Keep the prefix before every newly learned signed authority boundary. */
function frontierForAuthority(base: WorkspaceAdmissionBase, authority: WorkspaceWriteAuthorityEvidence,
  raw: Automerge.Doc<WorkspaceDocumentV2>): WorkspaceAdmissionBase | undefined {
  const identity = admissionAuthorityIdentity(authority)
  if (identity === base.authorityIdentity) return base
  const previous = JSON.parse(base.authorityIdentity) as WorkspaceWriteAuthorityEvidence
  const { genesisOwner, revocations, deviceRevocations, departures, ownershipTransfers, successionClaims, currentOwner, currentEpoch } = previous
  if (!retainsOwnerProofCertificates(genesisOwner, authority.genesisOwner, WasmIdentityCrypto.verifyDeviceCertificateChain) ||
    admissionAuthorityIdentity({ ...authority, genesisOwner, revocations, deviceRevocations, departures,
      ownershipTransfers, successionClaims, currentOwner, currentEpoch }) !== base.authorityIdentity) return
  const transfers = addedControls(ownershipTransfers, authority.ownershipTransfers)
  const successions = addedControls(successionClaims, authority.successionClaims)
  const revoked = addedControls(revocations, authority.revocations)
  const revokedDevices = addedControls(deviceRevocations, authority.deviceRevocations)
  const departed = addedControls(departures, authority.departures)
  if (!transfers || !successions || !revoked || !revokedDevices || !departed) return
  const handovers = [...transfers, ...successions]
  if (authority.currentEpoch !== currentEpoch || authority.currentOwner.personId !== currentOwner.personId) {
    if (!handovers.some(record => record.payload.epoch === authority.currentEpoch &&
      record.payload.toOwnerPersonId === authority.currentOwner.personId)) return
  } else if (!retainsOwnerProofCertificates(currentOwner, authority.currentOwner, WasmIdentityCrypto.verifyDeviceCertificateChain)) return
  const boundaries = [...handovers, ...revoked, ...revokedDevices.map(row => row.record), ...departed.map(row => row.record)]
    .map(record => (record as ControlBoundary | null)?.payload?.workspaceHeads)
  if (!boundaries.length) return { ...base, authorityIdentity: identity }
  if (!boundaries.every((heads): heads is string[] =>
    Array.isArray(heads) && heads.length > 0 && heads.every(hash => typeof hash === "string"))) return
  return rewindFrontier(base, boundaries, identity, raw)
}

function rewindFrontier(base: WorkspaceAdmissionBase, boundaries: string[][], authorityIdentity: string,
  raw: Automerge.Doc<WorkspaceDocumentV2>): WorkspaceAdmissionBase | undefined {
  if (boundaries.some(heads => !Automerge.hasHeads(raw, heads))) throw new WorkspaceBoundaryPendingError()
  const headIdentity = canonicalizeJson([...base.heads].sort())
  if (boundaries.every(heads => canonicalizeJson([...heads].sort()) === headIdentity)) return { ...base, authorityIdentity }
  const document = Automerge.load<WorkspaceDocumentV2>(base.document)
  try {
    const earlier: string[][] = []
    for (const boundary of boundaries) {
      if (Automerge.hasHeads(document, boundary)) {
        earlier.push(boundary)
      } else if (!containsAdmittedFrontier(raw, boundary, base.heads)) {
        return
      }
    }
    if (!earlier.length) return { ...base, authorityIdentity }
    const cuts = earlier.map(heads => ({
      heads, later: new Set(Automerge.getChangesMetaSince(document, heads).map(change => change.hash)),
    }))
    const cut = cuts.find(candidate => cuts.every(other => candidate.heads.every(hash => !other.later.has(hash))))
    if (!cut) return
    const before = Automerge.clone(Automerge.view(document, cut.heads))
    try {
      const decisions = base.decisions.filter(decision => !cut.later.has(decision.hash))
      const trusted = new Set(decisions.map(decision => decision.hash))
      return { document: Automerge.save(before), heads: cut.heads, authorityIdentity, decisions,
        records: base.records.filter(record => record.signed.payload.hashes.some(hash => trusted.has(hash))) }
    } finally { Automerge.free(before) }
  } finally { Automerge.free(document) }
}

function containsAdmittedFrontier(raw: Automerge.Doc<WorkspaceDocumentV2>, boundary: string[], retainedHeads: string[]) {
  if (!Automerge.hasHeads(raw, retainedHeads)) return false
  const outside = new Set(Automerge.getChangesMetaSince(raw, boundary).map(change => change.hash))
  return retainedHeads.every(hash => !outside.has(hash))
}

function extendAdmission(base: WorkspaceAdmissionBase, authority: WorkspaceWriteAuthorityEvidence,
  input: { records: unknown[]; snapshot: ReturnType<typeof admissionSnapshot>; nowMs: number }, policy: AdmissionPolicy,
  document: Automerge.Doc<WorkspaceDocumentV2>) {
  const retained = frontierForAuthority(base, authority, document)
  if (!retained) return { fallback: "authority" as const }
  const previousHashes = new Set(retained.decisions.map(decision => decision.hash))
  const previousProofs = new Set(retained.records.map(admissionProofIdentity))
  const carriedProofs = new Map<string, WorkspaceChangeAuthorization>()
  const retainedProofs = new Set<string>()
  const redundantProofs: WorkspaceChangeAuthorization[] = []
  const redundantHashes = new Set<string>()
  const records: WorkspaceChangeAuthorization[] = []
  for (const record of input.records as WorkspaceChangeAuthorization[]) {
    const hashes = record.signed.payload.hashes
    const overlap = hashes.filter(hash => previousHashes.has(hash))
    if (overlap.length) {
      const proof = admissionProofIdentity(record)
      if (previousProofs.has(proof)) {
        retainedProofs.add(proof)
        if (overlap.length === hashes.length) {
          carriedProofs.set(proof, record)
          continue
        }
      } else if (overlap.length === hashes.length) {
        // The exact retained proofs own the prefix. Native verifies any new
        // envelope against its tail. Check new historical proofs once but keep
        // the original proof journal and classifications for the prefix.
        redundantProofs.push(record)
        for (const hash of overlap) redundantHashes.add(hash)
        continue
      }
    }
    records.push(record)
  }
  if (previousProofs.size !== retainedProofs.size) return { fallback: "proof" as const }
  if (redundantProofs.length) {
    if (!policy.admitWorkspaceChangeAuthorizations) throw new Error("Workspace proof admission is unavailable")
    policy.admitWorkspaceChangeAuthorizations(redundantProofs, input.snapshot, [...redundantHashes], input.nowMs)
  }
  try {
    const frontier = { heads: retained.heads, changeCount: retained.decisions.length,
      containsAutomation: retained.decisions.some(decision => decision.status.type === "admitted" && decision.status.role === "automation") }
    const result = (policy.evaluateCausalAdmissionFromFrontier ?? WasmTincanbanAdmission.evaluateCausalAdmissionFromFrontier)(
      frontier, { ...input, records }) as { plan: AdmissionPlan; reusedChanges: number; evaluatedChanges: number }
    const tail = result.plan
    const accepted = new Map(tail.verifiedAuthorizations.map(record => [admissionProofIdentity(record), record]))
    const verifiedAuthorizations = (input.records as WorkspaceChangeAuthorization[]).flatMap(record => {
      const key = admissionProofIdentity(record)
      const verified = carriedProofs.get(key) ?? accepted.get(key)
      if (!verified) return []
      carriedProofs.delete(key)
      accepted.delete(key)
      return [record]
    })
    const plan = { ...tail, verifiedAuthorizations, decisions: [...retained.decisions, ...tail.decisions]
      .sort((left, right) => left.hash.localeCompare(right.hash)) }
    return { ...result, plan, baseHeads: retained.heads }
  } catch (error) {
    if (!String(error).includes("Causal admission extension is not applicable:")) throw error
    return { fallback: "history" as const, detail: error instanceof Error ? error.message : String(error) }
  }
}

function evaluateTail(history: WorkspaceAdmissionInput["history"], policy: AdmissionPolicy,
  authority: WorkspaceWriteAuthorityEvidence, rawAdmission: Parameters<typeof extendAdmission>[2], document: Automerge.Doc<WorkspaceDocumentV2>) {
  if (history.kind === "basis") return { plan: WasmTincanbanAdmission.admitTail(history.basis, rawAdmission) as AdmissionPlan }
  const extension = extendAdmission(history.base, authority, rawAdmission, policy, document)
  if ("fallback" in extension) {
    const detail = "detail" in extension ? `: ${extension.detail}` : ""
    throw new Error(`Workspace admission requires recovery (${extension.fallback === "proof" ? "authorization proofs" : extension.fallback})${detail}`)
  }
  return { plan: extension.plan, extension }
}

function admissionRecords(bundle: IncomingAuthorizationBundle, policy: AdmissionPolicy, retained: boolean) {
  if (!retained) return policy.authorizationRecordPages(bundle).flat()
  return bundle.version === 1 ? bundle.records : bundle.pages.flat()
}

function prepareAdmissionAuthority(input: Omit<WorkspaceAdmissionSource, "local" | "remote">, policy: AdmissionPolicy,
  records: unknown[], documentOwner: string, remoteOwner: string, retained?: WorkspaceAdmissionBase): WorkspaceWriteAuthorityEvidence {
  const incoming = input.authorization.authority
  const previous = retained ? JSON.parse(retained.authorityIdentity) as WorkspaceWriteAuthorityEvidence : undefined
  // The admitted frontier already binds the original owner across a compact root.
  const genesisPersonId = previous?.genesisOwner.personId ?? (input.receivedBasis ? incoming.genesisOwner.personId : documentOwner)
  const authorityRecords = previous ? authorityCertificateEvidence(records, [previous.genesisOwner, previous.currentOwner]) : records
  return policy.prepareWriteEvidence({ incoming, known: input.knownAuthority, records: authorityRecords, genesisPersonId,
    remoteOwnerPersonId: remoteOwner }) as WorkspaceWriteAuthorityEvidence
}

function admitDocuments(input: Omit<WorkspaceAdmissionSource, "local" | "remote">, policy: AdmissionPolicy,
  local: Automerge.Doc<WorkspaceDocumentV2> | undefined, remote: Automerge.Doc<WorkspaceDocumentV2>,
  evaluate: AdmissionEvaluator, loadMs: number, retained?: WorkspaceAdmissionBase): WorkspaceAdmissionResult {
  let phaseStarted = performance.now()
  const bundle = input.authorization
  if (input.receivedBasis && !(input.receivedBasis instanceof WasmVerifiedReceivedHistoryBaseline)) throw new Error("Workspace basis must be Native-verified")
  // This port already has an authenticated local proof journal. Native parses
  // the new or affected records in evaluateTail, after removing retained proofs.
  const incomingRecords = admissionRecords(bundle, policy, Boolean(retained))
  const authority = prepareAdmissionAuthority(input, policy, incomingRecords, local?.ownerPersonId ?? remote.ownerPersonId,
    remote.ownerPersonId, retained)
  // The full raw union is the evaluator's evidence source. It includes hashes
  // already known locally so late authority evidence can reclassify them.
  const merged = local ? Automerge.merge(local, remote) : remote
  const rawBytes = Automerge.save(merged)
  const prepareMs = performance.now() - phaseStarted
  phaseStarted = performance.now()
  const rawAdmission = {
    records: incomingRecords,
    snapshot: admissionSnapshot(remote.id, authority, rawBytes),
    nowMs: input.now,
  }
  let evaluation: ReturnType<AdmissionEvaluator>
  try {
    evaluation = evaluate(authority, rawAdmission, merged)
  }
  catch (error) { throw explainWorkspaceBoundaryFailure(error, merged, authority) }
  const { plan, extension } = evaluation
  const policyMs = performance.now() - phaseStarted
  phaseStarted = performance.now()
  const { changesToCheck, actorByHash, operations } = indexTransitions(merged, plan, extension)
  const operationCount = Automerge.stats(merged).numOps
  const indexMs = performance.now() - phaseStarted
  phaseStarted = performance.now()
  assertPlanTransitions(input.receivedBasis, plan, merged, changesToCheck, actorByHash, operations)
  const transitionsMs = performance.now() - phaseStarted
  const profile = { loadMs, prepareMs, policyMs, indexMs, transitionsMs, changeCount: changesToCheck.size + (extension?.reusedChanges ?? 0),
    proofCount: incomingRecords.length, snapshotBytes: rawBytes.byteLength, operationCount,
    reusedChanges: extension?.reusedChanges ?? 0, evaluatedChanges: changesToCheck.size }
  return admissionResult(plan, incomingRecords as WorkspaceChangeAuthorization[], merged, extension ? plan.decisions.map(decision => decision.hash) : [...changesToCheck.keys()], profile,
    admissionAuthorityIdentity(authority), Boolean(extension))
}

function indexTransitions(merged: Automerge.Doc<WorkspaceDocumentV2>, plan: AdmissionPlan,
  extension?: { baseHeads: string[]; evaluatedChanges: number }) {
  const changesToCheck = new Map(Automerge.getChangesMetaSince(merged, extension?.baseHeads ?? [])
    .map(change => [change.hash, change]))
  if (extension && changesToCheck.size !== extension.evaluatedChanges) {
    throw new Error("Workspace frontier differs from Native tail")
  }
  const operations = indexDocumentOperations(merged, changesToCheck)
  const actorByHash = new Map<string, string>()
  for (const authorization of plan.verifiedAuthorizations) {
    for (const hash of authorization.signed.payload.hashes) {
      if (changesToCheck.has(hash)) actorByHash.set(hash, authorization.signed.payload.personId)
    }
  }
  return { changesToCheck, actorByHash, operations }
}

function admissionResult(plan: AdmissionPlan, verifiedInputs: WorkspaceChangeAuthorization[],
  merged: Automerge.Doc<WorkspaceDocumentV2>, neededHashes: string[], profile: Omit<WorkspaceAdmissionProfile, "resultMs">,
  authorityIdentity: string, retainedWireRecords: boolean): WorkspaceAdmissionResult {
  const phaseStarted = performance.now()
  const quarantinedHashes = plan.decisions.filter(decision => decision.status.type === "quarantined").map(decision => decision.hash)
  const pendingHashes = plan.decisions.filter(decision => decision.status.type === "pending").map(decision => decision.hash)
  const verifiedAuthorizations = retainedWireRecords ? plan.verifiedAuthorizations
    : restoreVerifiedWireRecords(verifiedInputs, plan.verifiedAuthorizations)
  const authorizedDocument = plan.authorizedDocument instanceof Uint8Array
    ? plan.authorizedDocument : Uint8Array.from(plan.authorizedDocument)
  let authorizedHeads: string[]
  if (!quarantinedHashes.length && !pendingHashes.length && plan.decisions.length === neededHashes.length) {
    authorizedHeads = Automerge.getHeads(merged)
  } else {
    const authorized = Automerge.load<WorkspaceDocumentV2>(authorizedDocument)
    try { authorizedHeads = Automerge.getHeads(authorized) }
    finally { Automerge.free(authorized) }
  }
  return { profile: { ...profile, resultMs: performance.now() - phaseStarted }, authorityIdentity,
    neededHashes,
    admittedHashes: plan.decisions.filter(decision => decision.status.type === "admitted").map(decision => decision.hash),
    // Only proofs the Rust verifier matched to a real raw change may enter the
    // durable evidence journal. An unmatched hash is untrusted input, not a
    // pending proof: persisting it could poison a later arriving change.
    verifiedAuthorizations,
    authorizationEvidence: verifiedAuthorizations,
    quarantinedHashes, pendingHashes,
    decisions: plan.decisions, authorizedDocument, authorizedHeads }
}

type ChangeIndex = Map<string, ReturnType<typeof Automerge.getChangesMetaSince>[number]>
function indexDocumentOperations(merged: Automerge.Doc<WorkspaceDocumentV2>, changesByHash: ChangeIndex) {
  // Expanding a large text history duplicates every operation in JavaScript.
  // The full before/after permission check below needs no expanded history.
  const backend = Automerge.getBackend(merged)
  function* boundedChanges() {
    for (const change of changesByHash.values())
      if (change.maxOp - change.startOp + 1 <= 32_768) yield backend.getChangeByHash(change.hash)!
  }
  const { targetsByHash, objectParents } = indexAdmissionOperations(boundedChanges())
  // Existing map IDs retain their original parent even if their large creation
  // change was omitted. Missing/deleted objects still use the full check.
  const entitiesId = Automerge.getObjectId(merged.entities)
  if (entitiesId) {
    objectParents.set(entitiesId, { parentId: "_root", key: "entities" })
    for (const [id, entity] of Object.entries(merged.entities)) {
      const objectId = Automerge.getObjectId(entity)
      if (objectId) objectParents.set(objectId, { parentId: entitiesId, key: id })
    }
  }
  return { targetsByHash, objectParents }
}

function assertPlanTransitions(receivedBasis: WasmVerifiedReceivedHistoryBaseline | undefined, plan: AdmissionPlan,
  merged: Automerge.Doc<WorkspaceDocumentV2>, changesByHash: ChangeIndex, actorByHash: Map<string, string>,
  { targetsByHash, objectParents }: ReturnType<typeof indexDocumentOperations>) {
  const basisGenesis = receivedHistoryBasisIdentity(receivedBasis)?.genesisHash
  for (const decision of plan.decisions) {
    if (decision.status.type !== "admitted" || decision.hash === basisGenesis) continue
    const change = changesByHash.get(decision.hash)
    if (change) {
      const operations = targetsByHash.get(change.hash)
      assertAdmittedTransition(merged, change, decision.status.role, actorByHash.get(change.hash), operations, objectParents)
    }
  }
}

function assertAdmittedTransition(
  document: Automerge.Doc<WorkspaceDocumentV2>,
  change: ReturnType<typeof Automerge.getChangesMetaSince>[number],
  role: "owner" | "editor" | "visitor" | "automation",
  actorPersonId: string | undefined,
  operations: readonly OperationTarget[] | undefined,
  objectParents: ReadonlyMap<string, { parentId: string; key: string }>,
): void {
  // Rust admission has already verified the owner-signed automation scope and
  // the exact before/after card effects. Automation has no manual UI role
  // capabilities, so reusing the broad workspace transition policy here would
  // either reject valid scoped changes or accidentally grant Editor semantics.
  if (role === "automation") return
  const touchedPaths = touchedPathsForChange(operations, objectParents)
  if (touchedPaths) {
    assertWorkspaceRootTransition(role, touchedPaths.rootKeys)
    if (touchedPaths.entityIds.size === 0) return
    const before = workspaceEntitiesAtHeads(document, change.deps)
    const after = workspaceEntitiesAtHeads(document, [change.hash])
    assertWorkspaceEntityTransitions(role, before, after, touchedPaths.entityIds, actorPersonId, document.id)
    return
  }
  // Ambiguous operations require the full transition check. Computing patches
  // first expands long Text values character by character, then discards that
  // work for bootstrap/entity-map replacement. Compare the views directly.
  assertFullTransition(document, change, role, actorPersonId)
}

type OperationTarget = Pick<ReturnType<typeof Automerge.decodeChange>["ops"][number], "obj" | "key">

/** Decode one change at a time; transition checks need targets, not text payloads. */
export function indexAdmissionOperations(changes: Iterable<Uint8Array>) {
  const objectParents = new Map<string, { parentId: string; key: string }>()
  const targetsByHash = new Map<string, OperationTarget[]>()
  let operationCount = 0
  for (const bytes of changes) {
    const decoded = Automerge.decodeChange(bytes)
    operationCount += decoded.ops.length
    for (const [id, parent] of indexOperationParents([decoded])) objectParents.set(id, parent)
    const objects = new Map<string, Set<string>>()
    const targets: OperationTarget[] = []
    for (const { obj, key } of decoded.ops) {
      let keys = objects.get(obj)
      if (!keys) objects.set(obj, keys = new Set())
      if (keys.has(key)) continue
      keys.add(key)
      targets.push({ obj, key })
    }
    targetsByHash.set(decoded.hash, targets)
  }
  return { objectParents, targetsByHash, operationCount }
}

export function touchedPathsForChange(
  operations: readonly OperationTarget[] | undefined,
  objectParents: ReadonlyMap<string, { parentId: string; key: string }>,
): { rootKeys: Set<string>; entityIds: Set<string> } | undefined {
  if (!operations?.length) return undefined
  const rootKeys = new Set<string>()
  const entityIds = new Set<string>()
  for (const operation of operations) {
    const path = operationObjectPath(operation.obj, objectParents)
    if (!path) return undefined
    if (path.length === 0) {
      if (operation.key === "entities") return undefined
      rootKeys.add(operation.key)
    } else if (path[0] === "entities") {
      entityIds.add(path.length === 1 ? operation.key : path[1]!)
    } else {
      rootKeys.add(path[0]!)
    }
  }
  return { rootKeys, entityIds }
}

export function indexOperationParents(
  decodedChanges: Iterable<ReturnType<typeof Automerge.decodeChange>>,
): Map<string, { parentId: string; key: string }> {
  const objectParents = new Map<string, { parentId: string; key: string }>()
  for (const decoded of decodedChanges) {
    for (const [index, operation] of decoded.ops.entries()) {
      if (!operation.action.startsWith("make")) continue
      const objectId = `${decoded.startOp + index}@${decoded.actor}`
      objectParents.set(objectId, { parentId: operation.obj, key: operation.key })
    }
  }
  return objectParents
}

function operationObjectPath(
  objectId: string,
  objectParents: ReadonlyMap<string, { parentId: string; key: string }>,
): string[] | undefined {
  if (objectId === "_root") return []
  const link = objectParents.get(objectId)
  if (!link) return undefined
  const parentPath = operationObjectPath(link.parentId, objectParents)
  return parentPath ? [...parentPath, link.key] : undefined
}

function assertFullTransition(
  document: Automerge.Doc<WorkspaceDocumentV2>,
  change: ReturnType<typeof Automerge.getChangesMetaSince>[number],
  role: "owner" | "editor" | "visitor" | "automation",
  actorPersonId: string | undefined,
): void {
  const before = Automerge.view(document, change.deps)
  const after = Automerge.view(document, [change.hash])
  assertWorkspaceTransition(role, before, after, actorPersonId)
}
