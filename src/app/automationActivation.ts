import { privateReplicaBinding } from "./rusty/privateReplicaBinding"
import { workspaceEditorHeads } from "../workspaceEditorDocument"
import type { prepareAutomationActivation as prepareActivation } from "./automation"
import type { useTincanban } from "../state"
import type { BlindReplicaConfig } from "./blindReplication"
import type { AutomationWorkerIdentity, AutomationConfiguration } from "./automation"
import { automationEntityId, automationLifecycle } from "../domain/automationLifecycle"
import { isLegacyAutomationGrant, parseAutomationApproval } from "../domain/automationApproval"
import { taskInboxes } from "../domain/automationTaskInbox"
import { isPrivateTaskScope } from "../product-replica/automationGrant"
import { hasEntityKind, type WorkspaceDocumentV2 } from "../domain/model"
import { canonicalizeJson, type LocalProfile } from "../domain/identity"
import { defaultProofStore } from "../domain/proofs"
import { resolveLocalSigningContext } from "../domain/localSigningContext"
import { SigningAuthorityChangedError } from "../domain/signingContext"
import { exportAuthorizationBundle, workspaceRole, localWorkspaceAdmissionAuthority, readWorkspaceSigningAuthority } from "../runtime/changeAuthorization"
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { assertWorkspaceReplicaPurpose } from "./rusty/replicaPurpose"
import { withLocalStateWriteLock } from "../localStateLock"
import { assertReplicaCredentialsUnfrozen, replicaCredentialFreezeKey } from "./rusty/replicaCredentialFreeze"
import { parseAutomationMeshConnection, type AutomationMeshConnection } from "../domain/automationMeshConnection"
import { withWorkspaceAuthorityRaceRetry } from "./workspaceAuthorityRetry"

type RenewalBinding = {
  grant: ReturnType<typeof parseAutomationApproval>["grant"]
  storage?: Pick<BlindReplicaConfig, "origin" | "scopeId" | "keyEpoch" | "servicePublicKey">
}

/** Use one configured writer for this board; no keys or bootstrap enter the navigation handoff. */
export async function exportAutomationConnectionPacket(tincanban: ReturnType<typeof useTincanban>,
  identity: AutomationWorkerIdentity, workspaceId: string, expectedFingerprint: string, configuration: AutomationConfiguration,
  renewal?: RenewalBinding, inboxColumnId?: string): Promise<string> {
  const { getReplicaConfigurations } = await import("./rusty/privateReplicaRepository")
  const profile = tincanban.getCurrentProfile()
  if (!profile || tincanban.getActiveDoc()?.id !== workspaceId) throw new Error("Open the selected board before approving automation")
  const configs = (await getReplicaConfigurations(profile.identity.personId))
    .filter(config => config.workspaceId === workspaceId && !config.removalPending && Boolean(config.writeToken))
    .filter(config => !renewal?.storage || sameRenewalStorage(config, renewal.storage))
    .sort((left, right) => left.origin.localeCompare(right.origin))
  const mesh = await captureAutomationMeshConnection(workspaceId)
  if (!configs[0] && !mesh) throw new Error("No workspace synchronization route is available for this board.")
  return exportApprovedAutomation(tincanban, configs[0] ?? { workspaceId }, JSON.stringify(identity), configuration, { renewal, expectedFingerprint, mesh, inboxColumnId })
}

async function captureAutomationMeshConnection(workspaceId: string): Promise<AutomationMeshConnection | undefined> {
  const { browserRelayUrls } = await import("../browserRelaySettings")
  const relays = browserRelayUrls()
  if (!relays?.length) return
  const { readWorkspacePeerRoutes } = await import("../runtime/workspaceEngineCheckpoint")
  const peers = await readWorkspacePeerRoutes(workspaceId)
  const routes = peers.flatMap(peer => relays.map(relayUrl => ({ relayUrl, peer }))).slice(0, 16)
  if (routes.length) return parseAutomationMeshConnection({ version: 1, routes })
}

export async function exportApprovedAutomation(tincanban: ReturnType<typeof useTincanban>, target: BlindReplicaConfig | { workspaceId: string },
  workerIdentity: string, configuration?: AutomationConfiguration,
  connection?: { renewal?: RenewalBinding; expectedFingerprint: string; mesh?: AutomationMeshConnection; inboxColumnId?: string }) {
  const { renewal, mesh, inboxColumnId, expectedFingerprint } = connection ?? {}
  const standing = Boolean(connection)
  const workspaceId = target.workspaceId
  let config = "readToken" in target ? JSON.parse(canonicalizeJson(target)) as BlindReplicaConfig : undefined
  configuration = configuration === undefined ? undefined : JSON.parse(canonicalizeJson(configuration)) as AutomationConfiguration
  if (config) assertWorkspaceReplicaPurpose(config)
  if (!config && !mesh) throw new Error("No workspace synchronization route is available for this board.")
  const { prepareAutomationActivation, automationBoardDescription } = await import("../app/automation")
  const profile = tincanban.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable")
  const prepare = async () => {
  const verifyOwnerDevice = () => {
    const current = tincanban.getCurrentProfile()
    if (!current || current.identity.personId !== profile.identity.personId || current.device.deviceId !== profile.device.deviceId ||
      current.certificate.signature !== profile.certificate.signature || tincanban.getActiveDoc()?.id !== workspaceId) {
      throw new Error("Owner device or workspace changed during automation approval")
    }
  }
  const ensureCurrent = async () => {
    verifyOwnerDevice()
    if (config) await assertReplicaCredentialsUnfrozen(profile.identity.personId, config)
    verifyOwnerDevice()
  }
  if (config && !mesh) config = await readCurrentScopeConfig(tincanban, config, profile, ensureCurrent)
  await ensureCurrent()
  const doc = await tincanban.readWorkspaceDoc(workspaceId)
  if (connection && (!expectedFingerprint || automationBoardDescription(doc, configuration, inboxColumnId).fingerprint !== expectedFingerprint)) {
    throw new Error("Board automation settings changed. Review the updated access before approving.")
  }
  const worker = JSON.parse(workerIdentity) as AutomationWorkerIdentity
  if (renewal) requireRenewalBinding(doc, worker.definitionId, config, renewal)
  const capturedHeads = workspaceEditorHeads(doc).sort().join(",")
  const activeWorkspaceMatches = () => {
    const active = tincanban.getActiveDoc()
    return Boolean(active && active.id === doc.id && workspaceEditorHeads(active).sort().join(",") === capturedHeads)
  }
  const currentAuthority = async () => {
    await ensureCurrent()
    if (!activeWorkspaceMatches()) throw new Error("Workspace changed during automation approval")
    if (await workspaceRole(doc, profile) !== "owner") throw new Error("Only the current workspace owner can approve automation")
    await ensureCurrent()
    if (!activeWorkspaceMatches()) throw new Error("Workspace changed during automation approval")
    const evidence = await localWorkspaceAdmissionAuthority(doc)
    await ensureCurrent()
    if (!activeWorkspaceMatches() || evidence.authority.currentOwner.personId !== profile.identity.personId) {
      throw new Error("Workspace owner authority changed during automation approval")
    }
    return canonicalizeJson([evidence.fingerprint, evidence.authority.currentEpoch])
  }
  const draftApproval = async () => {
    const revision = await currentAuthority()
    const requireDraftAuthority = async () => {
      if (await currentAuthority() !== revision) throw new SigningAuthorityChangedError()
      return revision
    }
    const bytes = await tincanban.readWorkspaceBytes(workspaceId)
    const authorization = await exportAuthorizationBundle(bytes)
    const storage = await captureApprovalStorage(standing, config, mesh)
    if (storage) assertNoOtherLegacyAutomation(doc, worker)
    const packet = await prepareAutomationActivation({ profile, doc, bytes, authorization, blind: config ?? { workspaceId },
      worker, configuration, mesh, inboxColumnId, membership: storage?.membership, serviceIssuerKeyId: storage?.issuerKeyId,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      signingContext: async (purpose, binding) => {
        const stored = await defaultProofStore.listCertificates()
        const certificates = [...authorization.authority.currentOwner.certificates,
          ...stored.filter(value => value.payload.personId === profile.identity.personId)]
        return resolveLocalSigningContext(profile, purpose, binding, {
          certificates, ensureCurrent, currentAuthority: requireDraftAuthority, expiresAt: Date.now() + 60_000,
        })
      } })
    await requireDraftAuthority()
    return { packet, storage }
  }
  // Nothing has been persisted yet. A retry takes fresh owner evidence.
  const { packet, storage } = await withWorkspaceAuthorityRaceRetry(draftApproval, verifyOwnerDevice)
  await ensureCurrent()
  if (config?.historicalContentKeyVariants) {
    const { assertAutomationKeyHistorySupported } = await import("./automationInstanceClient")
    await assertAutomationKeyHistorySupported(worker.origin)
    await ensureCurrent()
  }
  packet.initial = await recordBoardApproval(tincanban, doc, packet, profile, worker, Boolean(configuration || standing), ensureCurrent)
  if (config && (!mesh || storage)) {
    const { syncWorkspace } = await import("./rusty/workspaceSync")
    if (!await syncWorkspace(tincanban, config, verifyOwnerDevice, { send: true })) {
      throw new Error("Workspace snapshot is still pending")
    }
  }
  await ensureCurrent()
  return serializeApprovedConnection(packet, profile, storage, mesh, ensureCurrent)
  }
  return config ? withLocalStateWriteLock(await replicaCredentialFreezeKey(profile.identity.personId, config.origin), prepare) : prepare()
}

async function captureApprovalStorage(standing: boolean, config: BlindReplicaConfig | undefined, mesh?: AutomationMeshConnection) {
  if (!standing || !config) return
  const { automationStorageCapabilities, readServiceScopeAuthority } = await import("./automationServiceAccess")
  try {
    const { issuerKeyId, membership } = await automationStorageCapabilities(config)
    if (mesh && !membership) return
    return { config, readServiceScopeAuthority, membership, issuerKeyId: membership ? undefined : issuerKeyId }
  } catch (error) {
    if (!mesh) throw error
  }
}

async function serializeApprovedConnection(packet: ActivationPacket, profile: LocalProfile,
  storage: Awaited<ReturnType<typeof captureApprovalStorage>>, mesh: AutomationMeshConnection | undefined,
  ensureCurrent: () => Promise<void>): Promise<string> {
  if (!storage) return JSON.stringify({ ...packet, ...(mesh ? { blind: undefined } : {}) }, null, 2)
  const scopeAuthoritySnapshot = await storage.readServiceScopeAuthority(profile, storage.config, ensureCurrent)
  return JSON.stringify({ ...packet, blind: { ...packet.blind, readToken: "", writeToken: "" },
    initial: { ...packet.initial, scopeAuthoritySnapshot } }, null, 2)
}

function assertNoOtherLegacyAutomation(doc: WorkspaceDocumentV2, worker: AutomationWorkerIdentity) {
  const own = automationEntityId(worker.definitionId ?? worker.integrationId ?? worker.personId)
  if (Object.values(doc.entities).some(entity => hasEntityKind(entity, "automation") && entity.id !== own &&
    automationLifecycle(entity).state !== "deleted" && isLegacyAutomationGrant(parseAutomationApproval(entity.approval).grant))) {
    throw new Error("Another automation on this board still uses expiring access. Review its access before continuing.")
  }
}

type ActivationPacket = Awaited<ReturnType<typeof prepareActivation<Awaited<ReturnType<typeof exportAuthorizationBundle>>, { workspaceId: string }>>>

async function recordBoardApproval(tincanban: ReturnType<typeof useTincanban>, doc: WorkspaceDocumentV2,
  packet: ActivationPacket, profile: LocalProfile, worker: AutomationWorkerIdentity, replaceExisting: boolean, ensureCurrent: () => Promise<void>) {
  const id = automationEntityId(packet.definition.payload.id)
  const existing = doc.entities[id]
  const approval = JSON.stringify({ definition: packet.definition, grant: packet.grant })
  if (!existing) {
    if (tincanban.getActiveDoc()?.id !== packet.workspaceId) throw new Error("Open the automation workspace before approval")
    await ensureCurrent()
    await tincanban.executeCommandAsync({ kind: "createAutomation", definition: packet.definition.payload,
      approval, executor: { origin: worker.origin, personId: worker.personId } })
    await ensureCurrent()
  }
  else if (replaceExisting && hasEntityKind(existing, "automation") &&
    canonicalizeJson(JSON.parse(existing.approval)) !== canonicalizeJson(JSON.parse(approval))) {
    await ensureCurrent()
    await tincanban.executeCommandAsync({ kind: "configureAutomation", definition: packet.definition.payload,
      approval })
    await ensureCurrent()
  }
  const currentBytes = await tincanban.readWorkspaceBytes(packet.workspaceId)
  const latestAuthorization = await exportAuthorizationBundle(currentBytes)
  const previousCertificates = packet.initial.authorization.authority.currentOwner.certificates ?? []
  if (latestAuthorization.authority.currentOwner.personId !== profile.identity.personId ||
    latestAuthorization.authority.currentEpoch !== packet.grant.payload.accessEpoch) {
    throw new Error("Workspace owner authority changed before automation export")
  }
  const certificates = new Map([...latestAuthorization.authority.currentOwner.certificates, ...previousCertificates]
    .map(certificate => [canonicalizeJson(certificate), certificate]))
  const currentAuthorization = { ...latestAuthorization, authority: { ...latestAuthorization.authority,
    currentOwner: { ...latestAuthorization.authority.currentOwner, certificates: [...certificates.values()] } } }
  const workspaceId = packet.workspaceId
  const guard = () => {
    if (tincanban.getActiveDoc()?.id !== workspaceId || tincanban.getCurrentProfile()?.device.deviceId !== profile.device.deviceId) {
      throw new Error("Workspace or identity changed while exporting the checkpoint")
    }
  }
  guard()
  const authority = await readWorkspaceSigningAuthority(workspaceId)
  await ensureCurrent()
  if (authority.invalid || !authority.authority?.scopeAuthoritySnapshot) throw new Error("Board is missing its signed authority record")
  const { openWorkspaceArchiveSource } = await import("./workspaceArchivedEngine")
  const source = await openWorkspaceArchiveSource(tincanban, workspaceId)
  let history: { signedJson: string; document: string; proofs: Array<{ objectId: string; bytes: string }> } | undefined
  try {
    const baseline = source.lineage.at(-1)
    if (baseline) {
      const { fetchWorkspaceHistoryBaselineEvidence } = await import("@meta-uber/mesh-workspace")
      const current = async () => { guard(); await ensureCurrent(); await source.ensureCurrent(); guard() }
      const evidence = await fetchWorkspaceHistoryBaselineEvidence(baseline, source.read(source.identity(baseline)), current)
      await current()
      history = { signedJson: evidence.signed, document: evidence.document,
        proofs: Object.entries(evidence.objects).map(([objectId, bytes]) => ({ objectId, bytes })) }
    }
  } finally { source.dispose() }
  return { ...packet.initial, document: encodeBlindBytes(currentBytes), authorization: currentAuthorization,
    scopeAuthoritySnapshot: authority.authority.scopeAuthoritySnapshot, ...(history ? { history } : {}) }
}

export async function registerConnectionServiceAccess(tincanban: Pick<ReturnType<typeof useTincanban>, "getCurrentProfile" | "readWorkspaceDoc">,
  identity: AutomationWorkerIdentity, value: unknown, ensureIdentity: () => void) {
  const packet = value as { workspaceId: string; definition: unknown; grant: unknown; blind?: BlindReplicaConfig;
    mesh?: unknown; initial: { scopeAuthoritySnapshot: unknown } }
  const { definition, grant } = parseAutomationApproval(JSON.stringify({ definition: packet.definition, grant: packet.grant }))
  const profile = tincanban.getCurrentProfile()
  if (!profile || grant.payload.personId !== identity.personId || packet.workspaceId !== grant.payload.workspaceId) {
    throw new Error("Retained workspace approval is invalid")
  }
  const ensureCurrent = async () => {
    ensureIdentity()
    const doc = await tincanban.readWorkspaceDoc(packet.workspaceId)
    const entity = doc.entities[automationEntityId(definition.payload.id)]
    if (!hasEntityKind(entity, "automation") || automationLifecycle(entity).state === "deleted" ||
      entity.executor.personId !== identity.personId || entity.executor.origin !== identity.origin ||
      canonicalizeJson(parseAutomationApproval(entity.approval)) !== canonicalizeJson({ definition, grant }) ||
      await workspaceRole(doc, profile) !== "owner") throw new Error("Workspace approval changed before registering service access")
    const scope = grant.payload.automation
    if (isPrivateTaskScope(scope)) {
      const board = doc.entities[scope.boardId]
      if (!hasEntityKind(board, "board") || !taskInboxes(doc, board).some(column => column.id === scope.columns.inbox)) {
        throw new Error("The approved inbox column is no longer available")
      }
    }
    ensureIdentity()
  }
  const membership = "membership" in grant.payload.automation
  if (membership && packet.mesh) parseAutomationMeshConnection(packet.mesh)
  if (membership && !packet.blind) {
    if (!packet.mesh) throw new Error("Retained workspace connection is invalid")
    await ensureCurrent()
    return
  }
  if (isLegacyAutomationGrant(grant) || !packet.blind || packet.blind.workspaceId !== packet.workspaceId ||
    packet.blind.readToken !== "" || packet.blind.writeToken !== "") throw new Error("Retained service approval is invalid")
  const { registerAutomationServiceAccess } = await import("./automationServiceAccess")
  await registerAutomationServiceAccess(profile, packet.blind, identity, grant, packet.initial.scopeAuthoritySnapshot, ensureCurrent)
}

async function readCurrentScopeConfig(tincanban: ReturnType<typeof useTincanban>, requested: BlindReplicaConfig,
  profile: LocalProfile, ensureCurrent: () => Promise<void>): Promise<BlindReplicaConfig> {
  await ensureCurrent()
  const { getReplicaConfigurations } = await import("./rusty/privateReplicaRepository")
  const configs = await getReplicaConfigurations(profile.identity.personId)
  await ensureCurrent()
  const saved = configs.find(value => value.origin === requested.origin &&
    value.scopeId === requested.scopeId && value.workspaceId === requested.workspaceId && !value.removalPending)
  if (!saved || saved.servicePublicKey !== requested.servicePublicKey) throw new Error("Current Rusty workspace access is unavailable")
  const ensureIdentity = () => {
    const current = tincanban.getCurrentProfile()
    if (!current || current.identity.personId !== profile.identity.personId || current.identity.publicKey !== profile.identity.publicKey ||
      current.device.deviceId !== profile.device.deviceId || current.device.publicKey !== profile.device.publicKey ||
      current.certificate.signature !== profile.certificate.signature || tincanban.getActiveDoc()?.id !== requested.workspaceId) {
      throw new Error("Owner device or workspace changed during Rusty policy refresh")
    }
  }
  await assertReplicaCredentialsUnfrozen(profile.identity.personId, saved)
  ensureIdentity()
  const refreshed = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.origin === saved.origin &&
    value.scopeId === saved.scopeId && value.workspaceId === saved.workspaceId)
  await ensureCurrent()
  ensureIdentity()
  if (!refreshed || refreshed.removalPending ||
    privateReplicaBinding(profile.identity.personId, refreshed) !== privateReplicaBinding(profile.identity.personId, saved)) {
    throw new Error("Rusty workspace policy changed during automation approval; retry with refreshed access")
  }
  await assertReplicaCredentialsUnfrozen(profile.identity.personId, refreshed)
  return refreshed
}

function sameRenewalStorage(config: BlindReplicaConfig, expected: NonNullable<RenewalBinding["storage"]>): boolean {
  return config.origin === expected.origin && config.scopeId === expected.scopeId &&
    config.keyEpoch === expected.keyEpoch && config.servicePublicKey === expected.servicePublicKey
}

function requireRenewalBinding(doc: WorkspaceDocumentV2, definitionId: string | undefined, config: BlindReplicaConfig | undefined, renewal: RenewalBinding) {
  const current = doc.entities[automationEntityId(definitionId ?? "")]
  if (!hasEntityKind(current, "automation") || config && renewal.storage && !sameRenewalStorage(config, renewal.storage) ||
      canonicalizeJson(parseAutomationApproval(current.approval).grant) !== canonicalizeJson(renewal.grant)) {
    throw new Error("The existing automation or its storage changed. Review the access again.")
  }
}
