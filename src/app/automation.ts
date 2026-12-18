import type { evaluateWorkspaceCheckpoint, evaluateWorkspaceCheckpointInWorker } from "../runtime/workspaceEnginePolicy"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica"
import type { WorkspaceGrant } from "../domain/model"
import { createAutomationMembershipGrant, createStandingAutomationWorkspaceGrant, validJobColumns,
  type AutomationMembershipGrant, type AutomationMembershipScope, type StandingAutomationWorkspaceGrant } from "../product-replica/automationGrant"
import type { SignedEnvelope } from "../domain/identityCrypto"
import { canonicalizeJson, publicKeyId, verifyEnvelope, type LocalProfile } from "../domain/identity"
import { automationTypes, parseAutomationDefinition, type AutomationDefinition } from "../domain/automationContract"
import { taskInboxes } from "../domain/automationTaskInbox"
import { hasEntityKind, type DeviceCertificate, type WorkspaceDocumentV2 } from "../domain/model"
import { createAutomationWorkspaceGrant, validateCertificateChain, verifyWorkspaceGrant } from "../domain/proofs"
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { automationEntityId, automationLifecycle, isAutomationOrigin } from "../domain/automationLifecycle"
import { isLegacyAutomationGrant, isServiceAutomationGrant, parseAutomationApproval } from "../domain/automationApproval"
import { verifyAutomationDefinition } from "../domain/automationDefinitionProof"
import { resolveSigningContext, signWithContext, signingEvidence, type VerifiedSigningContext } from "../domain/signingContext"
import { assertWorkspaceReplicaPurpose } from "./rusty/replicaPurpose"
import type { AutomationMeshConnection } from "../domain/automationMeshConnection"

export type AutomationConfiguration = Pick<AutomationDefinition, "name" | "type" | "typeVersion" | "parameters">

export type AutomationWorkerIdentity = {
  integrationId?: string
  definitionId?: string
  origin: string
  personId: string
  identityPublicKey: string
  deviceId: string
  devicePublicKey: string
  deviceCertificate: DeviceCertificate
}

type AutomationAuthorization = { version: 1; records: unknown[]; authority: {
  currentOwner: { personId: string; publicKey?: string; certificates?: DeviceCertificate[] }; currentEpoch: number
} }

type AutomationActivationInput<A extends AutomationAuthorization, B extends { workspaceId: string }> = {
  profile: LocalProfile; doc: WorkspaceDocumentV2; bytes: Uint8Array; authorization: A;
  blind: B; worker: AutomationWorkerIdentity; expiresAt: number; configuration?: AutomationConfiguration;
  mesh?: AutomationMeshConnection; membership?: boolean; serviceIssuerKeyId?: string; inboxColumnId?: string;
  signingContext?: (purpose: string, binding: Record<string, string | number>) => Promise<VerifiedSigningContext>
}

type AutomationActivation<A, B, G> = {
  version: 2; workspaceId: string; blind: B; grant: G; bindings: ReturnType<typeof selectAutomationBindings>;
  mesh?: AutomationMeshConnection;
  initial: { document: string; authorization: A; chat: null }; definition: SignedEnvelope<AutomationDefinition>
}

export function prepareAutomationActivation<A extends AutomationAuthorization, B extends { workspaceId: string }>(
  input: AutomationActivationInput<A, B> & { serviceIssuerKeyId: string; mesh?: undefined; membership?: undefined },
): Promise<AutomationActivation<A, B, StandingAutomationWorkspaceGrant>>
export function prepareAutomationActivation<A extends AutomationAuthorization, B extends { workspaceId: string }>(
  input: AutomationActivationInput<A, B> & { serviceIssuerKeyId?: undefined; mesh?: undefined; membership?: undefined },
): Promise<AutomationActivation<A, B, WorkspaceGrant>>
export function prepareAutomationActivation<A extends AutomationAuthorization, B extends { workspaceId: string }>(
  input: AutomationActivationInput<A, B>,
): Promise<AutomationActivation<A, B, WorkspaceGrant | StandingAutomationWorkspaceGrant | AutomationMembershipGrant>>

/** Produces private activation data only after local owner approval. */
export async function prepareAutomationActivation<
  A extends AutomationAuthorization,
  B extends { workspaceId: string },
>(input: AutomationActivationInput<A, B>): Promise<AutomationActivation<A, B,
    WorkspaceGrant | StandingAutomationWorkspaceGrant | AutomationMembershipGrant>> {
  assertWorkspaceReplicaPurpose(input.blind)
  const live = input
  input = captureActivationInput(input)
  const { profile, doc, authorization, blind, worker } = input
  if (authorization.authority.currentOwner.personId !== profile.identity.personId || blind.workspaceId !== doc.id) {
    throw new Error("Only the verified workspace owner can approve automation")
  }
  await validateWorkerIdentity(profile, worker)
  let bindings = selectAutomationBindings(doc, input.configuration, input.inboxColumnId)
  const definitionId = worker.definitionId ?? worker.integrationId ?? worker.personId
  const existing = doc.entities[automationEntityId(definitionId)]
  const { expiresAt, serviceIssuerKeyId, mesh } = input
  const membership = Boolean(mesh || input.membership)
  if (membership && serviceIssuerKeyId) throw new Error("Conflicting automation access modes")
  let configuration = input.configuration
  let signedFieldOrder: readonly string[] | undefined
  const initial = { document: encodeBlindBytes(input.bytes), authorization, chat: null }
  if (existing) {
    const prior = await resolveExistingActivation({ existing, bindings, input })
    if (prior.approval) return { version: 2 as const, workspaceId: doc.id, blind, ...prior.approval, mesh, bindings: prior.bindings, initial }
    configuration = prior.configuration
    bindings = prior.bindings
    signedFieldOrder = prior.signedFieldOrder
  }
  const { configured, type, parameters, typeVersion } = configuredActivation({ doc, configuration }, bindings)
  const contextFor = input.signingContext ?? ((purpose: string, binding: Record<string, string | number>) =>
    resolveSigningContext({ profile, purpose, binding, certificates: authorization.authority.currentOwner.certificates ?? [profile.certificate],
      authorityRevision: canonicalizeJson(authorization.authority), current: async () => ({ personId: live.profile.identity.personId,
        deviceId: live.profile.device.deviceId, authorityRevision: canonicalizeJson(live.authorization.authority) }) }))
  const grantContext = await contextFor("workspace-grant", { workspaceId: doc.id, personId: worker.personId,
    accessEpoch: authorization.authority.currentEpoch })
  initial.authorization = carryActivationSignerEvidence(profile, authorization, grantContext)
  const issuer = signingEvidence(grantContext)
  const intent = { workspaceId: doc.id, personId: worker.personId, accessEpoch: authorization.authority.currentEpoch }
  const signer = { personId: grantContext.personId, deviceId: grantContext.deviceId, publicKey: issuer.identity.publicKey,
    certificates: issuer.certificates, sign: <T extends { kind: string }>(payload: T) => signWithContext(grantContext, payload) }
  const grant = await issueGrant()
  async function issueGrant() {
    const { boardId, columns } = bindings
    if (columns.inbox !== undefined) {
      if (!membership || type.type !== "private-task" || typeVersion !== 1) throw new Error("Private tasks require workspace membership")
      return createAutomationMembershipGrant(profile, { ...intent,
        scope: { version: 1, boardId, columns, fieldIds: [], membership: { version: 1, definitionId } },
      }, signer)
    }
    const fieldIds = Object.values(bindings.fieldIds)
    const scope = { version: typeVersion, boardId, columns,
      fieldIds: signedFieldOrder?.filter(id => fieldIds.includes(id)) ?? fieldIds }
    if (membership) return createAutomationMembershipGrant(profile, {
      ...intent, scope: { ...scope, membership: { version: 1, definitionId } },
    }, signer)
    if (serviceIssuerKeyId) return createStandingAutomationWorkspaceGrant(profile, {
      ...intent, scope: { ...scope, service: { version: 1, definitionId, issuerKeyId: serviceIssuerKeyId } },
    }, signer)
    return createAutomationWorkspaceGrant(profile, doc.id, worker.personId, { ...scope, expiresAt },
      authorization.authority.currentEpoch, grantContext)
  }
  const definition: AutomationDefinition = parseAutomationDefinition({
    kind: "automation-definition", version: 1, id: definitionId,
    name: configured?.title ?? type.title, type: type.type, typeVersion: type.version,
    parameters, ...configuration, permissions: type.permissions,
    scope: { workspaceId: doc.id, boardId: bindings.boardId, grantId: grant.payload.grantId },
  })
  const definitionContext = await contextFor("automation-definition", { id: definitionId })
  assertActivationSigner(profile, definitionContext)
  return { version: 2 as const, workspaceId: doc.id, blind, mesh, grant, bindings, initial,
    definition: await signWithContext(definitionContext, definition) }
}

async function resolveExistingActivation({ existing, bindings, input }: {
  existing: WorkspaceDocumentV2["entities"][string]; bindings: ReturnType<typeof selectAutomationBindings>;
  input: AutomationActivationInput<AutomationAuthorization, { workspaceId: string }>
}) {
  if (!hasEntityKind(existing, "automation")) throw new Error("Automation instance ID is occupied")
  const { profile, worker, authorization, doc, bytes, configuration, serviceIssuerKeyId, mesh } = input
  const membership = Boolean(mesh || input.membership)
  const approval = parseAutomationApproval(existing.approval)
  const priorBindings = { ...bindings, columns: { ...bindings.columns } }
  if (!approval.grant.payload.automation.columns.applied) delete priorBindings.columns.applied
  await verifyExistingAutomationApproval(existing, approval, profile, worker, authorization, doc.id, priorBindings, bytes,
    Boolean(configuration || serviceIssuerKeyId || membership), serviceIssuerKeyId, membership)
  if (!serviceIssuerKeyId && !membership) return configuration ? { bindings, configuration } : { bindings: priorBindings, approval }
  const { name, type, typeVersion, parameters } = approval.definition.payload
  const existingConfiguration = { name, type, typeVersion, parameters }
  if (configuration && canonicalizeJson(configuration) !== canonicalizeJson(existingConfiguration)) {
    throw new Error("Automation access upgrade must preserve the existing configuration")
  }
  if ("membership" in approval.grant.payload.automation || serviceIssuerKeyId && !isLegacyAutomationGrant(approval.grant)) {
    return { bindings: priorBindings, approval }
  }
  return { bindings: priorBindings, configuration: existingConfiguration,
    signedFieldOrder: approval.grant.payload.automation.fieldIds }
}

function configuredActivation(
  input: { doc: WorkspaceDocumentV2; configuration?: AutomationConfiguration }, bindings: ReturnType<typeof selectAutomationBindings>,
) {
  const { doc } = input
  const board = doc.entities[bindings.boardId]
  const workflow = hasEntityKind(board, "board") && bindings.columns.inbox === undefined ? board.automation : undefined
  const configured = workflow?.types.at(-1)
  const typeVersion = supportedGrantVersion(input.configuration?.typeVersion ?? configured?.version)
  const type = automationTypes.find(value => value.type === (input.configuration?.type ?? configured?.type) && value.version === typeVersion)
  if (!type || (type.type === "private-task") !== (bindings.columns.inbox !== undefined)) throw new Error("Automation type version is unsupported")
  const parameters = input.configuration?.parameters ?? configured?.defaults ?? type.defaults
  applyBindingConditions(workflow?.conditions ?? [], bindings, parameters)
  return { configured, type, parameters, typeVersion }
}

function supportedGrantVersion(value: number | undefined): 1 | 2 {
  if (value !== 1 && value !== 2) throw new Error("Unsupported automation grant version")
  return value
}

function applyBindingConditions(conditions: Array<{ group: "columns" | "fieldIds"; key: string; parameter: string; includes: string | number | boolean }>,
  bindings: ReturnType<typeof selectAutomationBindings>, parameters: Record<string, unknown>) {
  for (const condition of conditions) {
    const value = parameters[condition.parameter]
    if (!Array.isArray(value) || !value.includes(condition.includes)) delete (bindings[condition.group] as Record<string, string | undefined>)[condition.key]
  }
}

async function validateWorkerIdentity(profile: LocalProfile, worker: AutomationWorkerIdentity): Promise<void> {
  const certificate = worker.deviceCertificate
  if (worker.personId === profile.identity.personId || worker.personId !== await publicKeyId(worker.identityPublicKey)
    || worker.deviceId !== await publicKeyId(worker.devicePublicKey)
    || certificate.payload.personId !== worker.personId || certificate.payload.deviceId !== worker.deviceId
    || certificate.payload.devicePublicKey !== worker.devicePublicKey
    || !(await validateCertificateChain(certificate, worker.identityPublicKey, [])).ok) {
    throw new Error("Worker identity certificate is invalid")
  }
  if (!isAutomationOrigin(worker.origin)) throw new Error("Worker public identity must include its service origin")
}

export function automationBoardDescription(doc: WorkspaceDocumentV2, configuration?: AutomationConfiguration, inboxColumnId?: string) {
  if (configuration?.type === "private-task") {
    const board = activeBoard(doc)
    const inboxes = taskInboxes(doc, board).map(({ id, title }) => ({ id, title,
      fingerprint: canonicalizeJson([doc.id, board.id, board.title, id, title, configuration]) }))
    const selected = inboxes.find(column => column.id === inboxColumnId)
    if (inboxColumnId && !selected) throw new Error("Select an active inbox column")
    return { title: board.title, columns: [], fields: [], inboxes, fingerprint: selected?.fingerprint ?? "" }
  }
  const bindings = selectAutomationBindings(doc)
  configuredActivation({ doc, configuration }, bindings)
  const board = doc.entities[bindings.boardId]!
  return { title: board.title, columns: Object.values<string | undefined>(bindings.columns).map(id => doc.entities[id!]!.title),
    inboxes: [], fields: Object.values(bindings.fieldIds).map(id => doc.entities[id]!.title),
    fingerprint: canonicalizeJson([doc.id, bindings, configuration, hasEntityKind(board, "board") ? board.automation : null]) }
}

function activeBoard(doc: WorkspaceDocumentV2) {
  const boards = Object.values(doc.entities).filter(entity => hasEntityKind(entity, "board") && !entity.archivedAt)
  if (boards.length !== 1 || !hasEntityKind(boards[0], "board")) throw new Error("Select a workspace with one active board")
  return boards[0]
}

function selectAutomationBindings(doc: WorkspaceDocumentV2, configuration?: AutomationConfiguration, inboxColumnId?: string): {
  boardId: string; columns: AutomationMembershipScope["columns"]; fieldIds: Record<string, string>
} {
  const board = activeBoard(doc)
  if (configuration?.type === "private-task") {
    const inbox = taskInboxes(doc, board).find(column => column.id === inboxColumnId)
    if (!inbox) throw new Error("Select an active inbox column")
    return { boardId: board.id, columns: { inbox: inbox.id }, fieldIds: {} }
  }
  if (!board.automation) throw new Error("Configure automation bindings on this board")
  const resolve = (refs: Record<string, string>, kind: "column" | "field") => Object.fromEntries(Object.entries(refs).map(([key, id]) => {
    const entity = doc.entities[id]
    if (!entity || !hasEntityKind(entity, kind) || entity.archivedAt || entity.placement.parentId !== board.id) throw new Error(`Required automation binding is missing: ${key}`)
    return [key, id]
  }))
  const columns = resolve(board.automation.bindings.columns, "column")
  if (!validJobColumns(columns)) throw new Error("Required job automation columns are invalid")
  return { boardId: board.id, columns, fieldIds: resolve(board.automation.bindings.fieldIds, "field") }

}

async function verifyExistingAutomationApproval(existing: WorkspaceDocumentV2["entities"][string],
  approval: ReturnType<typeof parseAutomationApproval>, profile: LocalProfile,
  worker: AutomationWorkerIdentity, authorization: AutomationAuthorization, workspaceId: string,
  bindings: ReturnType<typeof selectAutomationBindings>, bytes: Uint8Array, renewal = false, serviceIssuerKeyId?: string, membership = false) {
    if (!hasEntityKind(existing, "automation") || existing.executor.personId !== worker.personId || existing.executor.origin !== worker.origin) {
      throw new Error("Automation instance is already bound to another executor")
    }
    if (automationLifecycle(existing).state === "deleted") throw new Error("Deleted automation cannot be reactivated")
    const grant = approval.grant
    if (!membership) assertTransportCompatibleApproval(grant, serviceIssuerKeyId)
    const epochChanged = approval.grant.payload.accessEpoch !== authorization.authority.currentEpoch
    if (epochChanged && (!renewal || !isLegacyAutomationGrant(grant))) throw new Error("Workspace owner authority changed; review and renew this automation approval")
    const owner = await existingApprovalIssuer(profile, authorization, workspaceId, bytes,
      approval.grant.payload.accessEpoch, renewal)
    await verifyAutomationDefinition(approval.definition, { workspaceId, boardId: bindings.boardId,
      grantId: approval.grant.payload.grantId, signerKeyId: approval.grant.signerKeyId }, owner)
    const validGrant = await verifyExistingGrant(grant, owner, renewal)
    if (!validGrant ||
      approval.grant.payload.personId !== worker.personId || canonicalizeJson(approval.grant.payload.automation.columns) !== canonicalizeJson(bindings.columns) ||
      canonicalizeJson([...approval.grant.payload.automation.fieldIds].sort()) !== canonicalizeJson(Object.values(bindings.fieldIds).sort())) {
      throw new Error("Existing automation approval is expired or its scope changed; review and renew this instance")
    }
}

function assertTransportCompatibleApproval(grant: ReturnType<typeof parseAutomationApproval>["grant"], issuerKeyId?: string) {
  if (isLegacyAutomationGrant(grant)) return
  if (!isServiceAutomationGrant(grant)) throw new Error("This automation is approved through Mesh membership")
  if (issuerKeyId !== grant.payload.automation.service.issuerKeyId) {
    throw new Error("Standing service approval belongs to another Rusty issuer")
  }
}

function approvalAuthority(authorization: AutomationAuthorization) {
  const authority = authorization.authority
  if (!("genesisOwner" in authority) || !("genesisEpoch" in authority) || !("ownershipTransfers" in authority) ||
      !("successionClaims" in authority) || !("revocations" in authority) || !("deviceRevocations" in authority) || !("departures" in authority)) {
    throw new Error("Automation renewal requires admitted ownership history")
  }
  return authority as WorkspaceWriteAuthorityEvidence
}

function comparableProof(proof: unknown) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return ""
  const retained = { ...proof } as Record<string, unknown>
  delete retained.ownerPublicKey
  delete retained.ownerCertificates
  if (retained.grant === null) delete retained.grant
  return canonicalizeJson(retained)
}

async function checkpointCoversApproval(profile: LocalProfile, authorization: AutomationAuthorization, workspaceId: string,
  bytes: Uint8Array, evidence: WorkspaceWriteAuthorityEvidence, evaluate: typeof evaluateWorkspaceCheckpoint | typeof evaluateWorkspaceCheckpointInWorker) {
  if (typeof indexedDB === "undefined") return false
  const { readWorkspaceEngineCheckpoint } = await import("../storageJournal")
  const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
  if (!checkpoint) return false
  const current = JSON.parse(checkpoint.configuration) as { localPerson?: string; localDevice?: string; localAccessEpoch?: number }
  if (current.localPerson !== profile.identity.personId || current.localDevice !== profile.device.deviceId ||
      current.localAccessEpoch !== evidence.currentEpoch) return false
  const authorityResult = await evaluate(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectAuthority" })
  const storedAuthority = (authorityResult as typeof authorityResult & { authority?: unknown }).authority
  if (canonicalizeJson(storedAuthority) !== canonicalizeJson(evidence)) return false
  const projection = await evaluate(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditorEvidence" })
  if (projection.reviewPending || !projection.editorDocument || !projection.editorProofs) return false
  const { inspectDocument } = await import("../runtime/workspaceDocumentWorkerClient")
  const containsFrontier = await inspectDocument({ kind: "frontier-in-document",
    bytes: Uint8Array.from(projection.editorDocument), candidateBytes: bytes })
  const proofs = new Set(projection.editorProofs.map(comparableProof))
  return containsFrontier && authorization.records.every(proof => proofs.has(comparableProof(proof)))
}

async function existingApprovalIssuer(profile: LocalProfile, authorization: AutomationAuthorization,
  workspaceId: string, bytes: Uint8Array, epoch: number, renewal: boolean) {
  if (!renewal || epoch === authorization.authority.currentEpoch && !("genesisOwner" in authorization.authority)) {
    return { personId: profile.identity.personId, publicKey: authorization.authority.currentOwner.publicKey ?? profile.identity.publicKey,
      certificates: authorization.authority.currentOwner.certificates ?? [profile.certificate] }
  }
  const evidence = approvalAuthority(authorization)
  const { currentOwner, currentEpoch, ...controls } = evidence
  const snapshot = { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document: Array.from(bytes) }
  const configuration = JSON.stringify({ localPerson: profile.identity.personId, localDevice: profile.device.deviceId, localAccessEpoch: currentEpoch })
  const policy = await import("../runtime/workspaceEnginePolicy")
  const evaluate = typeof window === "undefined" ? policy.evaluateWorkspaceCheckpoint : policy.evaluateWorkspaceCheckpointInWorker
  const admitted = await checkpointCoversApproval(profile, authorization, workspaceId, bytes, evidence, evaluate)
  if (!admitted) {
    const result = await evaluate(configuration, { snapshot, proofs: authorization.records }, undefined, { type: "recoverEditor" })
    if (!result.editorDocument || !result.recoveryDecisions || result.recoveryDecisions.some(value => value.status.type !== "admitted")) {
      throw new Error("Automation renewal requires fully admitted workspace history")
    }
  }
  const { meshRustRuntime } = await import("@meta-uber/mesh-replication/runtime")
  const role = meshRustRuntime().state.decideWorkspaceAccess({ snapshot, identity: { personId: profile.identity.personId,
    publicKey: profile.identity.publicKey, certificates: [profile.certificate] }, deviceId: profile.device.deviceId,
    departures: evidence.departures }, Date.now())
  if (role !== "owner") throw new Error("Automation renewal requires an authorized owner device")
  const { issuerAtAdmittedEpoch } = await import("../product-replica/historicalAutomationAuthority")
  return issuerAtAdmittedEpoch(evidence, epoch)
}

async function verifyExistingGrant(grant: ReturnType<typeof parseAutomationApproval>["grant"],
  owner: { personId: string; publicKey: string; certificates: DeviceCertificate[] }, renewal: boolean): Promise<boolean> {
  const key = grant.signerKeyId === owner.personId ? owner.publicKey
    : owner.certificates.find(value => value.payload.deviceId === grant.signerKeyId)?.payload.devicePublicKey
  if (!key) return false
  // Expired proof establishes the previous contract, never present execution rights.
  if (renewal || !isLegacyAutomationGrant(grant)) {
    return verifyEnvelope<typeof grant.payload>(grant, key)
  }
  return verifyWorkspaceGrant(grant, key)
}

function captureActivationInput<A extends AutomationAuthorization, B extends { workspaceId: string }>(input: AutomationActivationInput<A, B>): AutomationActivationInput<A, B> {
  return { ...input, profile: { ...input.profile, identity: structuredClone(input.profile.identity),
    device: structuredClone(input.profile.device), certificate: structuredClone(input.profile.certificate), privateKeys: { ...input.profile.privateKeys } },
    doc: JSON.parse(JSON.stringify(input.doc)) as WorkspaceDocumentV2, bytes: input.bytes.slice(),
    authorization: structuredClone(input.authorization), blind: structuredClone(input.blind), worker: structuredClone(input.worker),
    ...(input.mesh ? { mesh: structuredClone(input.mesh) } : {}),
    ...(input.configuration ? { configuration: structuredClone(input.configuration) } : {}) }
}

function assertActivationSigner(profile: LocalProfile, context: VerifiedSigningContext) {
  if (context.personId !== profile.identity.personId || context.deviceId !== profile.device.deviceId) {
    throw new Error("Activation signing context belongs to another owner device")
  }
}
function carryActivationSignerEvidence<A extends AutomationAuthorization>(profile: LocalProfile, authorization: A,
  context: VerifiedSigningContext): A {
  assertActivationSigner(profile, context)
  const evidence = signingEvidence(context)
  const certificates = new Map([...(authorization.authority.currentOwner.certificates ?? []), ...evidence.certificates]
    .map(certificate => [canonicalizeJson(certificate), certificate]))
  return { ...authorization, authority: { ...authorization.authority, currentOwner: { ...authorization.authority.currentOwner,
    publicKey: evidence.identity.publicKey, certificates: [...certificates.values()] } } }
}
