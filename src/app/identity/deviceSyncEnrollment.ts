import {
  createDeviceEnrollmentInvite, createPairingSecret, decodePairingFrame, encodePairingFrame,
  inspectPairingFrame, type DeviceEnrollmentInvitation,
} from "@meta-uber/mesh-pairing"
import { MeshReconnectPolicy } from "@meta-uber/mesh-runtime"
import { meshNetworkConnection } from "@meta-uber/mesh-transport"
import { defaultInvitationService, deriveTranscriptAuthCode } from "../peer/invitations"
import { createEnrollmentRequest, enrollmentPayload, installEnrollment, preflightEnrollment, readEnrollmentRequest,
  type EnrollmentRequestInfo } from "./enrollment"
import { defaultProofStore, certHashDefault } from "../../domain/proofs"
import { defaultStorage } from "../../storage"
import { registerDeviceInRoot } from "../../domain/personalRoot"
import type { LocalProfile } from "../../domain/identity"
import { createEnrollmentHistoryAuthorizationGuard } from "./enrollmentHistoryAuthorization"
import { acknowledgeEnrollment, acknowledgeEnrollmentDecline, awaitEnrollmentDeclineAcknowledgement,
  enrollmentDecline, rejectEnrollment, sendEnrollmentHandoffConfirmation, sendEnrollmentRejection } from "./enrollmentAcknowledgement"
export { sendEnrollmentRejection } from "./enrollmentAcknowledgement"
import { peerStore } from "../peer/peerStore"
import { startPersistentNode } from "../peer/persistentNode"
import type { SyncConnection, SyncNode } from "../peer/transport"
import { userMessage } from "../peer/deviceSyncState"
import { clearPairingLocation, showInviteQr } from "../peer/deviceSyncInviteView"
import type { PairingContext } from "../peer/deviceSyncContext"
import { traceEnrollment, beginEnrollmentDiagnostic, endEnrollmentDiagnostic, enrollmentDiagnosticUrl,
  traceEnrollmentOperation, enrollmentErrorReason as errorReason } from "../../diagnostics/enrollmentDiagnostics"
import { offlineRetryDelay } from "../peer/offlineRetry"
import { approveSamePersonWorkspace, receiveSamePersonWorkspaceBootstrap, selectActiveWorkspace, transferableWorkspaces } from "./deviceSyncSamePersonWorkspace"
import { invitationIssuerPeer, syncApprovedWorkspaces, serveEnrollmentWorkspaces } from "../../runtime/workspaceInvitation"
import type { MeshWorkspaceEnvelope } from "../peer/workspaceConnectionState"
import { meshIngressBudgetProfile } from "../../iroh"
import type { Context } from "@opentelemetry/api"


export type EnrollmentContext = PairingContext & {
  activeWorkspaceId?: () => string
  handoffNode: (reason: string) => Promise<void>
  identityChanged?: () => Promise<void>
  waitToReconnect: (milliseconds: number) => Promise<void>
  setApprovalResolver: (resolve: ((approved: boolean) => void) | undefined) => void
  denyPendingApproval: () => void
}

function isCurrent(context: EnrollmentContext, run: number) {
  return context.currentRun() === run
}

function pairingNode(context: EnrollmentContext) {
  return startPersistentNode(context.transport)
}

function enrollmentError(context: EnrollmentContext, run: number, err: unknown, fallback: string) {
  if (!isCurrent(context, run)) return
  context.state.step.value = "error"
  context.state.error.value = userMessage(err, fallback)
}

export async function selectDeviceEnrollment(context: EnrollmentContext) {
  let invite: DeviceEnrollmentInvitation | undefined
  const run = context.nextRun()
  context.state.step.value = "enroll-host-preparing"
  traceEnrollment(invite, "host", "started", run)
  try {
    await context.pauseMesh()
    await context.stopNode("Starting device enrollment")
    context.state.copyNotice.value = ""
    context.state.error.value = ""
    context.state.authCode.value = ""
    context.state.enrollmentDeviceName.value = ""
    context.state.enrollmentSameIdentity.value = false
    if (!context.workspaceStore) throw new Error("Device sync is unavailable.")
    const profile = await context.getProfile()
    const node = await pairingNode(context)
    if (!isCurrent(context, run)) return void node.close("Replaced")
    context.setNode(node)
    traceEnrollment(invite, "host", "node.started", run, { endpoint: node.endpointId.slice(0, 8) })
    const secret = createPairingSecret()
    invite = createDeviceEnrollmentInvite(node.endpointId, secret, profile)
    await beginEnrollmentDiagnostic(invite, "host")
    await defaultInvitationService.saveIssuedInvitation(invite)
    await showInviteQr(context.state, enrollmentDiagnosticUrl(context.origin(), invite))
    context.state.step.value = "enroll-host"
    await hostEnrollment(context, run, node, secret, invite, profile)
  } catch (err) {
    traceEnrollment(invite, "host", "failed", run, { reason: errorReason(err) }, "warn")
    enrollmentError(context, run, err, "Couldn’t start device sync.")
    endEnrollmentDiagnostic(invite, err)
  }
}

async function hostEnrollment(context: EnrollmentContext, run: number, node: SyncNode, secret: string, invite: DeviceEnrollmentInvitation, profile: LocalProfile) {
  const acceptor = await node.accept()
  traceEnrollment(invite, "host", "listening", run)
  void receiveEnrollment(context, run, node, acceptor, secret, invite, profile)
}

type EnrollmentCandidate = {
  connection: SyncConnection
  stream: Awaited<ReturnType<SyncConnection["acceptStream"]>>
  guest: Awaited<ReturnType<typeof readEnrollmentRequest>>
}

const enrollmentAdmissionLimit = 2
const enrollmentAdmissionTimeout = 15_000

export async function receiveEnrollment(context: EnrollmentContext, run: number, node: SyncNode, acceptor: Awaited<ReturnType<SyncNode["accept"]>>, secret: string, invite: DeviceEnrollmentInvitation, profile: LocalProfile) {
  const connections = new Set<SyncConnection>()
  const admissions = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    admissions.abort()
    context.denyPendingApproval()
    void closeEnrollmentConnections(connections)
    void acceptor.close().catch(() => {})
    void node.close("Enrollment timed out").catch(() => {})
  }, 600_000)
  try {
    const stopped = () => timedOut || !isCurrent(context, run)
    const candidate = await acceptEnrollmentCandidate(context, run, acceptor, connections, secret, invite, stopped, admissions.signal)
    if (!candidate) {
      if (!isCurrent(context, run)) return
      throw new Error(timedOut ? "Device enrollment timed out. Create a new link." : "Device enrollment connection closed. Create a new link.")
    }
    await acceptor.close().catch(() => {})
    admissions.abort()
    await closeEnrollmentConnections(connections, candidate.connection)
    await completeEnrollmentCandidate(context, run, node, candidate, secret, invite, profile, stopped)
  } catch (err) {
    traceEnrollment(invite, "host", "failed", run, { reason: errorReason(err) }, "warn")
    if (isCurrent(context, run)) console.error("Device enrollment host failed", err)
    enrollmentError(context, run, err, "Couldn’t add this device.")
    endEnrollmentDiagnostic(invite, err)
  } finally {
    endEnrollmentDiagnostic(invite)
    clearTimeout(timeout)
    admissions.abort()
    if (isCurrent(context, run)) context.setApprovalResolver(undefined)
    await closeEnrollmentConnections(connections)
    await acceptor.close().catch(() => {})
    if (isCurrent(context, run)) {
      try { await context.handoffNode("Enrollment finished") }
      catch (error) {
        if (!context.state.error.value) enrollmentError(context, run, error, "Couldn’t resume workspace sync.")
        await context.stopNode("Enrollment ended")
      }
    }
  }
}

async function acceptEnrollmentCandidate(context: EnrollmentContext, run: number, acceptor: Awaited<ReturnType<SyncNode["accept"]>>, connections: Set<SyncConnection>, secret: string, invite: DeviceEnrollmentInvitation, stopped: () => boolean, signal: AbortSignal) {
  const admissions = new Set<Promise<EnrollmentCandidate | undefined>>()
  let pendingAccept: Promise<SyncConnection | undefined> | undefined
  let listenerClosed = false
  while (!stopped()) {
    if (!listenerClosed && !pendingAccept && admissions.size < enrollmentAdmissionLimit) pendingAccept = acceptor.accept()
    const event = await nextEnrollmentAdmissionEvent(admissions, pendingAccept)
    if (event.type === "cancelled") continue
    if (event.type === "connection") {
      pendingAccept = undefined
      if (!event.connection) listenerClosed = true
      else {
        connections.add(event.connection)
        traceEnrollment(invite, "host", "connection.accepted", run)
        admissions.add(readEnrollmentCandidate(run, event.connection, connections, secret, invite, signal))
      }
    } else {
      admissions.delete(event.admission)
      if (event.candidate) {
        closeLateEnrollmentConnection(pendingAccept, connections)
        return event.candidate
      }
    }
    if (listenerClosed && !admissions.size) return undefined
  }
  closeLateEnrollmentConnection(pendingAccept, connections)
}

type EnrollmentAdmissionEvent =
  | { type: "admission"; admission: Promise<EnrollmentCandidate | undefined>; candidate: EnrollmentCandidate | undefined }
  | { type: "connection"; connection: SyncConnection | undefined }
  | { type: "cancelled" }

async function nextEnrollmentAdmissionEvent(admissions: Set<Promise<EnrollmentCandidate | undefined>>, pendingAccept: Promise<SyncConnection | undefined> | undefined): Promise<EnrollmentAdmissionEvent> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const events: Promise<EnrollmentAdmissionEvent>[] = [...admissions].map(async (admission): Promise<EnrollmentAdmissionEvent> => ({
      type: "admission", admission, candidate: await admission,
    }))
    if (pendingAccept) events.push(pendingAccept.then(connection => ({ type: "connection", connection })))
    events.push(new Promise(resolve => { timer = setTimeout(() => resolve({ type: "cancelled" }), 100) }))
    return await Promise.race(events)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function closeLateEnrollmentConnection(pendingAccept: Promise<SyncConnection | undefined> | undefined, connections: Set<SyncConnection>) {
  void pendingAccept?.then(async connection => {
    if (!connection) return
    connections.add(connection)
    await connection.close().catch(() => {})
    connections.delete(connection)
  }).catch(() => {})
}

async function readEnrollmentCandidate(run: number, connection: SyncConnection, connections: Set<SyncConnection>, secret: string, invite: DeviceEnrollmentInvitation, signal: AbortSignal): Promise<EnrollmentCandidate | undefined> {
  let verified = false
  try {
    const stream = await admissionDeadline(connection.acceptStream(), signal)
    const raw = await admissionDeadline(stream.read(), signal)
    const header = inspectPairingFrame(raw)
    if (header.type !== "enroll-request" || header.secret !== secret) {
      traceEnrollment(invite, "host", "frame.rejected", run, { type: header.type }, "warn")
      return undefined
    }
    const guest = await readEnrollmentRequest(decodePairingFrame(raw, "enroll-request", secret), invite)
    traceEnrollment(invite, "host", "request.verified", run, { deviceId: guest.deviceId.slice(0, 8) })
    verified = true
    return { connection, stream, guest }
  } catch (err) {
    traceEnrollment(invite, "host", "connection.rejected", run, { reason: errorReason(err) }, "warn")
  } finally {
    if (!verified) {
      connections.delete(connection)
      await connection.close().catch(() => {})
    }
  }
}

async function admissionDeadline<T>(work: Promise<T>, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    if (signal.aborted) throw new Error("Enrollment admission cancelled.")
    return await Promise.race([work, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Enrollment connection did not authenticate in time.")), enrollmentAdmissionTimeout)
    }), new Promise<T>((_, reject) => {
      abort = () => reject(new Error("Enrollment admission cancelled."))
      signal.addEventListener("abort", abort, { once: true })
    })])
  } finally {
    if (timer) clearTimeout(timer)
    if (abort) signal.removeEventListener("abort", abort)
  }
}

async function closeEnrollmentConnections(connections: Set<SyncConnection>, keep?: SyncConnection) {
  await Promise.all([...connections].filter(connection => connection !== keep).map(async connection => {
    connections.delete(connection)
    await connection.close().catch(() => {})
  }))
}

async function completeEnrollmentCandidate(context: EnrollmentContext, run: number, node: SyncNode, candidate: EnrollmentCandidate, secret: string, invite: DeviceEnrollmentInvitation, profile: LocalProfile, stopped: () => boolean) {
  if (stopped()) return
  const { connection, stream, guest } = candidate
  const claim = await defaultInvitationService.claimInvitation(invite.invitationId, guest.deviceId)
  if (!claim.ok) throw new Error(claim.error)
  if (stopped()) return
  const authCode = await deriveTranscriptAuthCode(secret, invite.invitationId, guest.publicKey)
  if (stopped()) return
  context.state.authCode.value = authCode
  context.state.enrollmentDeviceName.value = guest.displayName
  context.state.enrollmentSameIdentity.value = Boolean(guest.identityAuthorityView)
  context.state.step.value = "enroll-host-pending"
  context.state.isOpen.value = true
  const approved = await waitForApproval(context, run)
  if (stopped()) return
  if (!approved) {
    traceEnrollment(invite, "host", "declined", run, { deviceId: guest.deviceId.slice(0, 8) })
    await rejectEnrollment(stream, secret)
    await awaitEnrollmentDeclineAcknowledgement(connection, secret).catch(() => undefined)
    throw new Error("Device enrollment was declined or cancelled.")
  }
  context.state.step.value = "enroll-syncing"
  traceEnrollment(invite, "host", "approved", run, { deviceId: guest.deviceId.slice(0, 8) })
  await traceEnrollmentOperation(invite, "host.approval", diagnosticContext =>
    approveEnrollment(context, run, node, stream, connection, secret, invite, profile, guest, diagnosticContext))
  traceEnrollment(invite, "host", "completed", run, { deviceId: guest.deviceId.slice(0, 8) })
}

async function waitForApproval(context: EnrollmentContext, run: number) {
  return new Promise<boolean>(resolve => {
    const timer = setInterval(() => {
      if (!isCurrent(context, run)) {
        clearInterval(timer)
        resolve(false)
      }
    }, 100)
    context.setApprovalResolver((approved: boolean) => {
      clearInterval(timer)
      resolve(approved)
    })
  })
}

async function approveEnrollment(
  context: EnrollmentContext,
  run: number,
  node: SyncNode,
  stream: Awaited<ReturnType<SyncConnection["acceptStream"]>>,
  connection: SyncConnection,
  secret: string,
  invite: DeviceEnrollmentInvitation,
  profile: LocalProfile,
  guest: EnrollmentRequestInfo,
  diagnosticContext?: Context,
) {
  if (guest.identityAuthorityView) {
    await approveSamePersonWorkspace(context, run, node, stream, connection, invite, profile, guest)
    return
  }
  const result = await defaultInvitationService.approveEnrollment(invite.invitationId, guest, profile)
  if (!result.ok) throw new Error(result.error)
  const certificateHash = await certHashDefault(result.certificate)
  await defaultProofStore.putCertificate(certificateHash, result.certificate)
  const root = await defaultStorage.updatePersonalRootForIdentity(profile.identity.personId, current => {
    if (!current) throw new Error("Personal identity is unavailable. Reload and try again.")
    registerDeviceInRoot(current, { ...guest, certificateHash, addedAt: new Date().toISOString() })
    return current
  })
  if (!root) throw new Error("Personal identity is unavailable. Reload and try again.")
  const ensureCurrent = () => { if (!isCurrent(context, run)) throw new Error("Enrollment session is no longer current") }
  const [identitySdk, identityProfileRoot, enrollment, authorityStore] = await Promise.all([
    import("@meta-uber/mesh-identity"), import("../../domain/identityProfileRoot"), import("./enrollment"),
    import("./identityAuthorityStore"),
  ])
  const currentAuthority = await authorityStore.requireIdentityAuthorityView(profile.identity.personId)
  await enrollment.assertActiveIdentityEnrollmentDevice(currentAuthority, currentAuthority, profile.identity.personId,
    profile.device.deviceId, profile.device.publicKey)
  const enrollmentAuthority = await identitySdk.createIdentityAuthorityView(profile.identity,
    { certificates: [...currentAuthority.certificates, result.certificate], revocations: currentAuthority.revocations },
    await identityProfileRoot.rootIdentityProfileState(root))
  const acceptedAuthority = await authorityStore.mergeIdentityAuthorityView(enrollmentAuthority, ensureCurrent)
  await enrollment.assertActiveIdentityEnrollmentDevice(acceptedAuthority, acceptedAuthority, profile.identity.personId,
    profile.device.deviceId, profile.device.publicKey)
  await enrollment.assertActiveIdentityEnrollmentDevice(acceptedAuthority, acceptedAuthority, profile.identity.personId,
    result.certificate.payload.deviceId, result.certificate.payload.devicePublicKey)
  const transfer = await transferableWorkspaces(context, profile)
  const workspaces = transfer.workspaces
  const ids = workspaces.map(item => item.id)
  const active = selectActiveWorkspace(context, ids)
  const { isDeviceRevoked } = await import("../peer/workspaceConnectionState")
  const { assertPeerAuthorityCurrent } = await import("../peer/workspacePeerAuthorityFence")
  for (const id of ids) {
    await assertPeerAuthorityCurrent(id)
    const authority = await peerStore.getWorkspaceAuthority(id)
    if (!authority || isDeviceRevoked(authority, profile.identity.personId, guest.deviceId)) {
      throw new Error("Current workspace authority does not admit this device")
    }
    await assertPeerAuthorityCurrent(id)
  }
  const { restoreEnrolledRustyAccess } = await import("./enrollmentDeviceRestoration")
  await restoreEnrolledRustyAccess(profile, guest.deviceId, ids, ensureCurrent, diagnosticContext)
  const { prepareWorkspaceInvitationHost } = await import("../peer/workspaceInvitationHost")
  const owner = await prepareWorkspaceInvitationHost(transfer.ownerIds, node, profile, ensureCurrent)
  const memberIds = ids.filter(id => !transfer.ownerIds.includes(id))
  const { createOwnerReconnectPort } = await import("../peer/ownerReconnectPort")
  const mesh = createOwnerReconnectPort({ getProfile: context.getProfile, ensureNode: async () => node, assertActive: ensureCurrent })
  const memberEnvelopes = await mesh.invitationPayload(memberIds, transfer.grants)
  const envelopes = ids.map(id => {
    const envelope = owner.envelopes.find(value => value.workspaceId === id) ?? memberEnvelopes.find(value => value.workspaceId === id)
    if (!envelope) throw new Error("Current workspace route or grant is unavailable")
    return envelope
  })
  for (const envelope of envelopes) invitationIssuerPeer(envelope, invite)
  const historyGuard = createEnrollmentHistoryAuthorizationGuard({ workspaceIds: ids, profile,
    remoteDeviceId: guest.deviceId, isCurrent: () => isCurrent(context, run), readProfile: context.getProfile,
    readWorkspaces: ids => peerStore.readWorkspaceAuthorization(ids) })
  const payload = await enrollmentPayload(invite, profile, result.certificate, root, workspaces, active, envelopes, transfer.grants)
  await historyGuard()
  const { recordEnrollmentWorkspaceReceipt } = await import("./enrollmentWorkspaceReceipt")
  for (const envelope of envelopes) {
    await recordEnrollmentWorkspaceReceipt({ workspaceId: envelope.workspaceId, genesisOwner: envelope.ownerPersonId,
      invite, profile, recipientDeviceId: guest.deviceId, recipientPublicKey: guest.publicKey, authorityView: acceptedAuthority,
      grant: transfer.grants.find(grant => grant.payload.workspaceId === envelope.workspaceId), assertCurrent: ensureCurrent, guard: historyGuard })
  }
  await stream.send(encodePairingFrame("enroll-approved", secret, payload))
  await stream.closeSend()
  await serveEnrollmentWorkspaces({ connection, invite, envelopes, profile, chat: context.workspaceStore,
    assertActive: ensureCurrent, approval: payload, guard: historyGuard })
  context.state.step.value = "enroll-host-done"
}

export async function requestDeviceEnrollment(context: EnrollmentContext, invite: DeviceEnrollmentInvitation) {
  const run = context.nextRun()
  let connection: SyncConnection | undefined
  let handedOff = false
  context.state.step.value = "enroll-guest-waiting"
  context.state.error.value = ""
  await beginEnrollmentDiagnostic(invite, "guest")
  traceEnrollment(invite, "guest", "started", run, { endpoint: invite.issuerEndpoint.slice(0, 8) })
  try {
    if (!context.workspaceStore) throw new Error("Device sync is unavailable.")
    await context.pauseMesh()
    await context.stopNode("Starting device enrollment")
    const profile = await context.getProfile()
    context.state.authCode.value = await deriveTranscriptAuthCode(invite.secret, invite.invitationId, profile.device.publicKey)
    const node = await startPersistentNode(context.transport)
    if (!isCurrent(context, run)) return void node.close("Replaced")
    context.setNode(node)
    traceEnrollment(invite, "guest", "node.started", run, { endpoint: node.endpointId.slice(0, 8) })
    const rawConnection = await dialEnrollmentPeer(context, run, node, invite)
    connection = rawConnection
    if (!rawConnection || !isCurrent(context, run)) return
    connection = meshNetworkConnection(rawConnection, meshIngressBudgetProfile())
    traceEnrollment(invite, "guest", "connected", run)
    await receiveEnrollmentApproval(context, run, node, connection, invite, profile)
    connection = undefined
    handedOff = true
  } catch (err) {
    traceEnrollment(invite, "guest", "failed", run, { reason: errorReason(err) }, "warn")
    if (isCurrent(context, run)) console.error("Device enrollment guest failed", err)
    enrollmentError(context, run, err, "Couldn’t add this device. Create a new link and try again.")
    endEnrollmentDiagnostic(invite, err)
  } finally {
    endEnrollmentDiagnostic(invite)
    await connection?.close().catch(() => {})
    if (isCurrent(context, run) && !handedOff) {
      try { await context.handoffNode("Enrollment finished") }
      catch (error) {
        if (!context.state.error.value) enrollmentError(context, run, error, "Couldn’t resume workspace sync.")
        await context.stopNode("Enrollment ended")
      }
    }
  }
}

export async function dialEnrollmentPeer(context: EnrollmentContext, run: number, node: SyncNode, invite: DeviceEnrollmentInvitation) {
  const reconnect = new MeshReconnectPolicy()
  const peerKey = `enrollment:${invite.issuerEndpoint}`
  try {
    for (let attempt = 0; isCurrent(context, run); attempt++) {
      const mode = reconnect.mode(node, peerKey)
      traceEnrollment(invite, "guest", "dial.started", run, { attempt: attempt + 1, mode })
      try {
        const connection = await reconnect.dial(node, peerKey, invite.issuerEndpoint)
        traceEnrollment(invite, "guest", "dial.connected", run, { attempt: attempt + 1, plannedMode: mode })
        return connection
      } catch (err) {
        traceEnrollment(invite, "guest", "dial.failed", run, { attempt: attempt + 1, plannedMode: mode,
          reason: errorReason(err) }, "warn")
        // An unpublished invitation endpoint can fail both routes temporarily.
        // Keep racing both on retry rather than pinning an unproven relay route.
        if (attempt >= 4) throw err
        await context.waitToReconnect(offlineRetryDelay(attempt + 1))
      }
    }
  } finally {
    reconnect.free()
  }
}

async function receiveEnrollmentApproval(context: EnrollmentContext, run: number, node: SyncNode, connection: SyncConnection, invite: DeviceEnrollmentInvitation, profile: LocalProfile) {
  const stream = await connection.openStream()
  await stream.send(encodePairingFrame("enroll-request", invite.secret, await createEnrollmentRequest(invite, profile)))
  await stream.closeSend()
  traceEnrollment(invite, "guest", "request.sent", run)
  const response = decodePairingFrame(await stream.read(), "enroll-approved", invite.secret)
  const declined = enrollmentDecline(response)
  if (declined) {
    await acknowledgeEnrollmentDecline(connection, invite.secret)
    throw new Error(declined)
  }
  if (!isCurrent(context, run)) return
  context.state.step.value = "enroll-syncing"
  traceEnrollment(invite, "guest", "approved", run)
  const approvalKind = (() => {
    try { return (JSON.parse(new TextDecoder().decode(response)) as { payload?: { kind?: unknown } }).payload?.kind }
    catch { return undefined }
  })()
  if (approvalKind === "device-workspace-bootstrap-approval") {
    await receiveSamePersonWorkspaceBootstrap(context, run, node, connection, invite, profile, response)
    return
  }
  const ensureCurrent = () => { if (!isCurrent(context, run)) throw new Error("Device enrollment was cancelled") }
  const store = context.workspaceStore!
  let workspaceCount: number
  try {
    const prepared = await traceEnrollmentOperation(invite, "guest.preflight", () => preflightEnrollment(response, invite, profile))
    const ids = prepared.payload.workspaces.map(item => item.id)
    const envelopes = prepared.payload.meshWorkspaces as MeshWorkspaceEnvelope[]
    const grants = prepared.payload.grants
    for (const envelope of envelopes) invitationIssuerPeer(envelope, invite)
    ensureCurrent()
    const enrolled = await traceEnrollmentOperation(invite, "guest.activate-identity", diagnosticContext =>
      installEnrollment(prepared, profile, context.state.replacementPersonId.value, ensureCurrent, diagnosticContext))
    await context.identityChanged?.()
    ensureCurrent()
    const { createOwnerReconnectPort } = await import("../peer/ownerReconnectPort")
    const mesh = createOwnerReconnectPort({ getProfile: context.getProfile, ensureNode: async () => node, assertActive: ensureCurrent })
    const workspaceInvitation = await mesh.prepareInvitation(envelopes, ids, enrolled.profile, grants)
    await workspaceInvitation.install()
    const advertisements = await mesh.createGuestAdvertisements(ids, node.endpointId, enrolled.profile)
    const guard = createEnrollmentHistoryAuthorizationGuard({ workspaceIds: ids, profile: enrolled.profile,
      remoteDeviceId: invite.issuerDeviceId, isCurrent: () => isCurrent(context, run), readProfile: context.getProfile,
      readWorkspaces: workspaces => peerStore.readWorkspaceAuthorization(workspaces) })
    await traceEnrollmentOperation(invite, "guest.receive-workspaces", () => syncApprovedWorkspaces({ connection, invite,
      envelopes, advertisements, grants, profile: enrolled.profile, chat: store, assertActive: ensureCurrent, guard }))
    await guard()
    await store.activate(enrolled.activeWorkspaceId)
    workspaceCount = ids.length
  } catch (error) {
    await sendEnrollmentRejection(connection, invite.secret, error).catch(() => undefined)
    throw error
  }
  ensureCurrent()
  await acknowledgeEnrollment(connection, invite.secret, response)
  await context.handoffNode("Enrollment finished")
  await sendEnrollmentHandoffConfirmation(connection, invite.secret)
  context.state.step.value = "enroll-guest-done"
  traceEnrollment(invite, "guest", "completed", run, { workspaces: workspaceCount })
  clearPairingLocation()
}
