import { encodePairingFrame, type DeviceEnrollmentInvitation } from "@meta-uber/mesh-pairing"
import { canonicalizeJson, type LocalProfile } from "../../domain/identity"
import type { WorkspaceGrant } from "../../domain/model"
import { registerWorkspaceInRoot } from "../../domain/personalRoot"
import { defaultStorage } from "../../storage"
import { compareAndSwapLocal } from "../../localDb"
import { planPersonalRootUpdate } from "../../storagePersonalRoot"
import { changeReplicaPreference, portableReplicaState, type PrivateReplicaState } from "../rusty/privateReplicaPreferences"
import { exportPrivateReplicaState, getIdentityReplicaConfigurations, getReplicaConfigurations,
  planPrivateReplicaImport } from "../rusty/privateReplicaRepository"
import { identityDevicePreferencesChanged } from "./identityDevicePreferenceEvents"
import { assertReplicaCredentialsUnfrozen } from "../rusty/replicaCredentialFreeze"
import { assertActiveIdentityEnrollmentDevice, createSamePersonWorkspaceBootstrap, preflightSamePersonWorkspaceBootstrap,
  type EnrollmentRequestInfo } from "./enrollment"
import { readIdentityAuthorityView, mergeIdentityAuthorityView } from "./identityAuthorityStore"
import { createEnrollmentHistoryAuthorizationGuard } from "./enrollmentHistoryAuthorization"
import { acknowledgeEnrollment, sendEnrollmentHandoffConfirmation } from "./enrollmentAcknowledgement"
import { peerStore } from "../peer/peerStore"
import type { SyncConnection, SyncNode } from "../peer/transport"
import { createOwnerReconnectPort, type OwnerReconnectPort } from "../peer/ownerReconnectPort"
import { assertPeerAuthorityCurrent } from "../peer/workspacePeerAuthorityFence"
import { readWorkspaceParticipantGrant } from "../peer/workspaceParticipants"
import { readInvitationAuthority } from "@meta-uber/mesh-workspace"
import type { WorkspaceMeshCredential } from "../peer/peerStore"
import type { MeshWorkspaceEnvelope } from "../peer/workspaceConnectionState"
import { syncApprovedWorkspaces, serveEnrollmentWorkspaces } from "../../runtime/workspaceInvitation"
import type { WorkspaceChatStore } from "../peer/workspacePeerMetadata"
import type { EnrollmentContext } from "./deviceSyncEnrollment"
import { traceEnrollment, traceEnrollmentOperation } from "../../diagnostics/enrollmentDiagnostics"
import { clearPairingLocation } from "../peer/deviceSyncInviteView"

export async function transferableWorkspaces(context: EnrollmentContext, profile: LocalProfile) {
  const workspaces: Array<{ id: string; title: string }> = [], grants: WorkspaceGrant[] = [], ownerIds: string[] = []
  for (const item of context.availableWorkspaces) {
    if (!context.workspaceOwner || await context.workspaceOwner(item.id) === profile.identity.personId) {
      workspaces.push(item); ownerIds.push(item.id)
    } else {
      const grant = await readWorkspaceParticipantGrant(item.id, profile.identity.personId)
      if (grant) { workspaces.push(item); grants.push(grant) }
    }
  }
  if (!workspaces.length) throw new Error("No accessible workspaces are available to sync.")
  return { workspaces, grants, ownerIds }
}

function isCurrent(context: EnrollmentContext, run: number) {
  return context.currentRun() === run
}

export function selectActiveWorkspace(context: EnrollmentContext, ids: string[]) {
  const requested = context.activeWorkspaceId?.()
  return requested && ids.includes(requested) ? requested : ids[0]!
}

export async function approveSamePersonWorkspace(context: EnrollmentContext, run: number, node: SyncNode,
  stream: Awaited<ReturnType<SyncConnection["acceptStream"]>>, connection: SyncConnection,
  invite: DeviceEnrollmentInvitation, profile: LocalProfile, guest: EnrollmentRequestInfo) {
  const workspaceId = selectActiveWorkspace(context, context.availableWorkspaces.map(item => item.id))
  const workspace = context.availableWorkspaces.find(item => item.id === workspaceId)
  if (!workspace) throw new Error("Selected workspace is unavailable for device sync")
  const mesh = createOwnerReconnectPort({ getProfile: context.getProfile, ensureNode: async () => node,
    assertActive: () => { if (!isCurrent(context, run)) throw new Error("Identity workspace transfer was cancelled") } })
  await serveApprovedIdentityWorkspace({ profile, workspace, mesh,
    endpoint: node.endpointId, chat: context.workspaceStore,
    getProfile: context.getProfile, isCurrent: () => isCurrent(context, run), stream, connection, invite, guest })
  context.state.step.value = "enroll-host-done"
}

type WorkspaceTransferSession = {
  profile: LocalProfile
  mesh: OwnerReconnectPort
  endpoint?: string
  chat?: WorkspaceChatStore
  getProfile(): Promise<LocalProfile>
  isCurrent(): boolean
  connection: SyncConnection
  invite: DeviceEnrollmentInvitation
}

/** Reuse the signed bootstrap for an already approved Identity device, including boards without storage. */
export async function serveApprovedIdentityWorkspace(input: WorkspaceTransferSession & {
  workspace: { id: string; title: string }
  stream: Awaited<ReturnType<SyncConnection["acceptStream"]>>
  guest: EnrollmentRequestInfo
}) {
  const { profile, workspace, mesh, connection, invite, stream, guest } = input
  const workspaceId = workspace.id
  const secret = invite.secret
  const ensureCurrent = () => { if (!input.isCurrent()) throw new Error("Identity workspace transfer was cancelled") }
  const authorityView = await currentSamePersonEnrollmentAuthority(invite, profile, guest, ensureCurrent)
  const root = await defaultStorage.loadPersonalRoot()
  const reference = root?.identity.personId === profile.identity.personId ? root.workspaces[workspaceId] : undefined
  if (!reference || reference.forgotten) throw new Error("Selected workspace is not in the current Identity catalog")
  const storage = (await getReplicaConfigurations(profile.identity.personId)).filter(config => config.workspaceId === workspaceId)
  const identityStorage = (await getIdentityReplicaConfigurations(profile.identity.personId)).filter(config =>
    storage.some(workspaceConfig => workspaceConfig.origin === config.origin &&
      workspaceConfig.servicePublicKey === config.servicePublicKey))
  const assertStorageUnfrozen = async () => {
    for (const config of [...storage, ...identityStorage]) {
      await assertReplicaCredentialsUnfrozen(profile.identity.personId, config)
    }
  }
  await assertStorageUnfrozen()
  await assertPeerAuthorityCurrent(workspaceId)
  const grant = await readWorkspaceParticipantGrant(workspaceId, profile.identity.personId)
  const grants = grant ? [grant] : []
  ensureCurrent()
  const meshWorkspaces = grant
    ? await mesh.invitationPayload([workspaceId], grants, input.endpoint)
    : (await (await import("../peer/workspaceInvitationHost")).prepareWorkspaceInvitationHost(
      [workspaceId], { endpointId: invite.issuerEndpoint }, profile, ensureCurrent)).envelopes
  const [envelope] = meshWorkspaces
  if (!envelope) throw new Error("Current workspace route is unavailable")
  const issuer = envelope.peers.find(peer => peer.advertisement.payload.deviceId === invite.issuerDeviceId &&
    peer.advertisement.payload.endpoint === invite.issuerEndpoint)
  if (!issuer) throw new Error("Current workspace route is unavailable")
  const prepared = await mesh.prepareInvitation(meshWorkspaces, [workspaceId], profile, grants)
  if (storage.length && !prepared.entries.some(entry => entry.workspaceId === workspaceId &&
      (readInvitationAuthority(entry.plan).credential as WorkspaceMeshCredential).scopeAuthoritySnapshot)) {
    throw new Error("Current workspace scope authority is required for device sync")
  }
  ensureCurrent()
  const historyGuard = createEnrollmentHistoryAuthorizationGuard({ workspaceIds: [workspaceId], profile,
    remoteDeviceId: guest.deviceId, isCurrent: input.isCurrent, readProfile: input.getProfile,
    readWorkspaces: ids => peerStore.readWorkspaceAuthorization(ids) })
  await historyGuard()
  const bootstrap = { invite, profile, recipientDeviceId: guest.deviceId,
    recipientPublicKey: guest.publicKey, authorityView, workspace: { id: workspaceId, title: workspace.title, reference },
    meshWorkspaces, grants, storage, identityStorage }
  const payload = await createSamePersonWorkspaceBootstrap(bootstrap)
  const { recordEnrollmentWorkspaceReceipt } = await import("./enrollmentWorkspaceReceipt")
  await recordEnrollmentWorkspaceReceipt({ workspaceId, genesisOwner: envelope.ownerPersonId, invite, profile,
    recipientDeviceId: guest.deviceId, recipientPublicKey: guest.publicKey, authorityView, grant,
    assertCurrent: ensureCurrent, guard: historyGuard })
  await historyGuard()
  await assertStorageUnfrozen()
  await stream.send(encodePairingFrame("enroll-approved", secret, payload))
  await stream.closeSend()
  await serveEnrollmentWorkspaces({ connection, invite, envelopes: meshWorkspaces, profile, chat: input.chat,
    assertActive: ensureCurrent, approval: payload, guard: historyGuard })
}

async function currentSamePersonEnrollmentAuthority(invite: DeviceEnrollmentInvitation, profile: LocalProfile,
  guest: EnrollmentRequestInfo, ensureCurrent: () => void) {
  const requestView = guest.identityAuthorityView
  if (!requestView || invite.issuerPersonId !== profile.identity.personId) {
    throw new Error("Current Identity authority view is required for same-person device sync")
  }
  ensureCurrent()
  const currentView = await readIdentityAuthorityView(profile.identity.personId)
  if (!currentView) throw new Error("Current Identity authority view is required for same-person device sync")
  const accepted = await assertActiveIdentityEnrollmentDevice(currentView, requestView, profile.identity.personId,
    guest.deviceId, guest.publicKey)
  await assertActiveIdentityEnrollmentDevice(accepted.authorityView, accepted.authorityView,
    profile.identity.personId, profile.device.deviceId, profile.device.publicKey)
  await mergeIdentityAuthorityView(accepted.authorityView, ensureCurrent)
  ensureCurrent()
  const authorityView = await readIdentityAuthorityView(profile.identity.personId)
  if (!authorityView) throw new Error("Current Identity authority view is unavailable")
  const currentTarget = await assertActiveIdentityEnrollmentDevice(authorityView, authorityView,
    profile.identity.personId, guest.deviceId, guest.publicKey)
  await assertActiveIdentityEnrollmentDevice(currentTarget.authorityView, currentTarget.authorityView,
    profile.identity.personId, profile.device.deviceId, profile.device.publicKey)
  return authorityView
}

export async function receiveSamePersonWorkspaceBootstrap(context: EnrollmentContext, run: number, node: SyncNode,
  connection: SyncConnection, invite: DeviceEnrollmentInvitation, profile: LocalProfile, bytes: Uint8Array) {
  if (!context.workspaceStore) throw new Error("Device sync is unavailable")
  const mesh = createOwnerReconnectPort({ getProfile: context.getProfile, ensureNode: async () => node,
    assertActive: () => { if (!isCurrent(context, run)) throw new Error("Identity workspace transfer was cancelled") } })
  await receiveApprovedIdentityWorkspace({ profile, mesh,
    endpoint: node.endpointId, localEndpointId: node.endpointId, chat: context.workspaceStore, connection, invite, bytes,
    getProfile: context.getProfile, isCurrent: () => isCurrent(context, run), received: async workspaceId => {
      await context.workspaceStore!.activate(workspaceId)
      await context.identityChanged?.()
    }, handoff: async () => {
      await context.handoffNode("Enrollment finished")
    } })
  context.state.step.value = "enroll-guest-done"
  traceEnrollment(invite, "guest", "completed", run, { workspaces: 1 })
  clearPairingLocation()
}

/** Admit the signed workspace journal before publishing the local catalog reference. */
export async function receiveApprovedIdentityWorkspace(input: WorkspaceTransferSession & {
  localEndpointId: string
  bytes: Uint8Array
  expectedWorkspaceId?: string
  received?(workspaceId: string): Promise<void>
  handoff?(): Promise<void>
}) {
  const { profile, mesh, localEndpointId, connection, invite, bytes } = input
  const requestView = await readIdentityAuthorityView(profile.identity.personId)
  if (!requestView) throw new Error("Current Identity authority view is required for same-person device sync")
  const prepared = await preflightSamePersonWorkspaceBootstrap(bytes, invite, profile, requestView)
  const workspaceId = prepared.workspace.id
  if (input.expectedWorkspaceId && workspaceId !== input.expectedWorkspaceId) throw new Error("Identity peer returned another workspace")
  const workspaceIds = [workspaceId]
  const ensureCurrent = () => { if (!input.isCurrent()) throw new Error("Identity workspace transfer was cancelled") }
  ensureCurrent()
  const invitation = await mesh.prepareInvitation(prepared.meshWorkspaces as MeshWorkspaceEnvelope[], workspaceIds, profile, prepared.grants)
  if (prepared.storage.length && !invitation.entries.some(entry => entry.workspaceId === workspaceId &&
      (readInvitationAuthority(entry.plan).credential as WorkspaceMeshCredential).scopeAuthoritySnapshot)) {
    throw new Error("Current workspace authority is required for device sync")
  }
  const publishAccess = await prepareSamePersonWorkspaceAccess(profile, prepared, ensureCurrent)
  const historyGuard = createEnrollmentHistoryAuthorizationGuard({ workspaceIds, profile,
    remoteDeviceId: invite.issuerDeviceId, isCurrent: input.isCurrent, readProfile: input.getProfile,
    readWorkspaces: ids => peerStore.readWorkspaceAuthorization(ids) })
  await mergeIdentityAuthorityView(prepared.authorityView, ensureCurrent)
  await invitation.install()
  ensureCurrent()
  const advertisements = await mesh.createGuestAdvertisements(workspaceIds, localEndpointId, profile)
  const envelopes = prepared.meshWorkspaces as MeshWorkspaceEnvelope[]
  await traceEnrollmentOperation(invite, "guest.receive-workspace", () => syncApprovedWorkspaces({ connection,
    invite, profile, envelopes, advertisements, grants: prepared.grants, chat: input.chat,
    assertActive: ensureCurrent, guard: historyGuard }))
  await historyGuard()
  await publishAccess()
  await input.received?.(workspaceId)
  await historyGuard()
  await acknowledgeEnrollment(connection, invite.secret, bytes)
  await input.handoff?.()
  await sendEnrollmentHandoffConfirmation(connection, invite.secret)
  return workspaceId
}

async function prepareSamePersonWorkspaceAccess(profile: LocalProfile,
  prepared: Awaited<ReturnType<typeof preflightSamePersonWorkspaceBootstrap>>, ensureCurrent: () => void) {
  const personId = profile.identity.personId
  const { workspace, storage, identityStorage } = prepared
  const rootPlan = await planPersonalRootUpdate(personId, current => {
    if (!current || current.identity.publicKey !== profile.identity.publicKey) throw new Error("Local Identity catalog is unavailable")
    const existing = current.workspaces[workspace.id]
    if (existing) {
      if (existing.forgotten || existing.workspaceId !== workspace.id || existing.documentId !== workspace.reference.documentId) {
        throw new Error("Workspace catalog conflicts with the approved device bootstrap")
      }
      // Retain this device's catalog reference when the signed scope agrees.
      return current
    }
    registerWorkspaceInRoot(current, workspace.id, workspace.reference.documentId, workspace.reference.grantHash)
    return current
  })
  let replicaState: PrivateReplicaState = { ...await exportPrivateReplicaState(personId), actorId: crypto.randomUUID(), progress: {} }
  let replicaChanged = false
  const currentConfigs = await getReplicaConfigurations(personId)
  const currentIdentityConfigs = await getIdentityReplicaConfigurations(personId)
  const portable = (config: object) => {
    const value = { ...config, cursor: 0, lastUploaded: "" } as Record<string, unknown>
    delete value.preferenceRevision
    return value
  }
  for (const incoming of storage) {
    await assertReplicaCredentialsUnfrozen(personId, incoming)
    const sameScope = currentConfigs.find(config => config.origin === incoming.origin && config.scopeId === incoming.scopeId)
    const sameWorkspace = currentConfigs.find(config => config.origin === incoming.origin && config.workspaceId === workspace.id)
    if (sameScope) {
      if (canonicalizeJson(portable(sameScope)) !== canonicalizeJson(portable(incoming))) {
        throw new Error("Existing Rusty workspace access conflicts with the approved device bootstrap")
      }
      continue
    }
    if (sameWorkspace) throw new Error("Another Rusty scope is already connected to this workspace on this device")
    replicaState = changeReplicaPreference({ ...replicaState, actorId: crypto.randomUUID(), progress: {} }, incoming)
    replicaChanged = true
  }
  for (const incoming of identityStorage) {
    await assertReplicaCredentialsUnfrozen(personId, incoming)
    const existing = currentIdentityConfigs.find(config => config.origin === incoming.origin)
    if (existing) {
      if (canonicalizeJson(portable(existing)) !== canonicalizeJson(portable(incoming))) {
        throw new Error("Existing Identity profile Rusty access conflicts with the approved device bootstrap")
      }
      continue
    }
    replicaState = changeReplicaPreference({ ...replicaState, actorId: crypto.randomUUID(), progress: {} }, incoming)
    replicaChanged = true
  }
  const replicaPlan = replicaChanged ? await planPrivateReplicaImport(personId, portableReplicaState(replicaState))
    : { conditions: [], writes: [] }
  return async () => {
    ensureCurrent()
    if (!await compareAndSwapLocal({ conditions: [...rootPlan.conditions, ...replicaPlan.conditions],
      writes: [...rootPlan.writes, ...replicaPlan.writes] }, ensureCurrent)) {
      throw new Error("Workspace state changed during device bootstrap; retry with a new link")
    }
    identityDevicePreferencesChanged(personId)
  }
}
