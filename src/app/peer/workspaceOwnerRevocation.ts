import { createWorkspaceDeviceRevocation, createWorkspaceRevocation } from "@meta-uber/mesh-workspace"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import type { BrowserWorkspaceRuntime, WorkspaceRevocation } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import type { LocalProfile } from "../../domain/identity"
import { authorityFromCredential, peerStore, type WorkspaceMeshCredential } from "./peerStore"
import { meshRecordSigning, workspaceRecordSigning } from "./meshRecordSigning"
import { assertPeerAuthorityCurrent, inspectAdmittedWorkspace } from "./workspacePeerAuthorityFence"
import { withWorkspaceMutation } from "../../workspaceMutation"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceRevisionRecord } from "../../storageJournal"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"
import { refreshWorkspaceEngineAuthority } from "../../runtime/workspaceEngineJournal"
import { commitWorkspaceAuthority, completeWorkspaceAuthorityProjection } from "../../runtime/workspaceCommit"
import { publishVerifiedWorkspaceAuthorityProjection } from "../../runtime/workspaceAuthorityProjection"
import { checkStorageFailureHook, defaultStorage } from "../../storage"

async function readRevocationBasis(workspaceId: string, profile: LocalProfile) {
  await assertPeerAuthorityCurrent(workspaceId)
  const admission = await readWorkspaceAdmission(workspaceId)
  if (!admission?.heads.length) throw new Error("Workspace admission is unavailable")
  const credential = await peerStore.getWorkspaceCredential(workspaceId)
  const previous = await peerStore.getWorkspaceAuthority(workspaceId)
  if (!credential || !previous || previous.ownerPersonId !== profile.identity.personId || previous.ownerPublicKey !== profile.identity.publicKey) {
    throw new Error("Current workspace owner authority is unavailable")
  }
  return { admission, credential, previous }
}

/** An owner revocation is authoritative only after SDK admission and checkpoint CAS. */
export async function revokeWorkspaceParticipant(input: { workspaceId: string; personId: string; profile: LocalProfile;
  runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>; expectedGrantEpoch?: number; assertActive(): void }) {
  const { workspaceId, personId, profile, runtime, expectedGrantEpoch, assertActive } = input
  if (!personId || personId === profile.identity.personId) throw new Error("Workspace owner cannot revoke their own access")
  await resumePendingWorkspaceAuthority(workspaceId, profile, assertActive)
  const members = await runtime.invitationMembers()
  const keeper = expectedGrantEpoch === undefined ? undefined : await runtime.admittedMemberGrants(personId)
  if (expectedGrantEpoch === undefined ? !members.some(member => member.person === personId) : !keeper?.length) {
    if (await alreadyRevokedParticipant(workspaceId, personId, profile, expectedGrantEpoch)) return
    throw new Error("Workspace participant is already removed or unavailable")
  }
  if (expectedGrantEpoch !== undefined) {
    const { admittedKeeperMembers, keeperGrantForGeneration } = await import("./workspaceKeeperGrant")
    keeperGrantForGeneration(admittedKeeperMembers(keeper!), workspaceId, personId, expectedGrantEpoch)
  }
  const { admission, credential, previous } = await readRevocationBasis(workspaceId, profile)
  const epoch = await runtime.nextInvitationEpoch()
  const signing = await meshRecordSigning(profile, credential, { kind: "owner" }, peerStore)
  const record = await createWorkspaceRevocation(profile, workspaceId, personId, epoch, admission.heads, new Date().toISOString(), signing)
  await withWorkspaceMutation(workspaceId, async () => {
    assertActive()
    await assertPeerAuthorityCurrent(workspaceId)
    const current = await readWorkspaceRevisionRecord(workspaceId)
    if (!current?.workspaceEngine || current.revision !== admission.revision) throw new Error("Workspace changed while revoking access")
    const peers = await peerStore.listPeers(workspaceId)
    const planned = meshRustRuntime().state.planAuthorityMerge({ credential, peers, localPersonId: profile.identity.personId,
      localDeviceId: profile.device.deviceId, nowMs: Date.now(), records: { kind: "revocations", records: [record] } })
    const next = planned.credential as WorkspaceMeshCredential
    const projected = authorityFromCredential(next)
    const workspace = { id: workspaceId, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId }
    const verified = await localWorkspaceAdmissionAuthority(workspace, { authority: projected, invalid: false })
    const result = await refreshWorkspaceEngineAuthority(workspace, profile, current.workspaceEngine, { verified })
    if (!result) throw new Error("Workspace revocation was not admitted")
    const intent = { id: crypto.randomUUID(), personId, previous, projected }
    const database = await openWorkspaceJournal()
    const committed = await commitWorkspaceAuthority(database, workspaceId, current.revision, intent, result.checkpoint, result.projection, assertActive, checkStorageFailureHook)
    if (!committed.updated) throw new Error("Workspace changed while revoking access")
    await finishPendingAuthority(workspaceId, committed.updated, profile, assertActive)
  })
}

async function alreadyRevokedParticipant(workspaceId: string, personId: string, profile: LocalProfile, epoch?: number) {
  if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch <= 0) return false
  await assertPeerAuthorityCurrent(workspaceId)
  const { authority } = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: profile.identity.personId })
  return authority.currentOwner.personId === profile.identity.personId && authority.currentOwner.publicKey === profile.identity.publicKey &&
    (authority.revocations as WorkspaceRevocation[]).some(record => record.payload.personId === personId && record.payload.epoch >= epoch)
}

type DeviceBinding = { person: string; device: string; epoch: number }
type DeviceRemoval = { workspaceId: string; personId: string; deviceId: string; profile: LocalProfile; assertActive(): void }
type Revision = NonNullable<Awaited<ReturnType<typeof readWorkspaceRevisionRecord>>>

/** Bind the owner decision and the signed record to one local checkpoint. */
export async function revokeWorkspaceDevice(input: DeviceRemoval) {
  const { workspaceId, personId, deviceId, profile, assertActive } = input
  if (!deviceId || !personId || deviceId === profile.device.deviceId) throw new Error("Workspace device binding is unavailable or ambiguous")
  await resumePendingWorkspaceAuthority(workspaceId, profile, assertActive)
  const retry = await withWorkspaceMutation(workspaceId, () => revokeAtCheckpoint(input))
  if (retry && await withWorkspaceMutation(workspaceId, () => revokeAtCheckpoint(input, retry))) {
    throw new Error("Workspace changed while removing device")
  }
}

async function revokeAtCheckpoint(input: DeviceRemoval, expectedBinding?: string) {
  const { workspaceId, personId, deviceId, profile, assertActive } = input
  assertActive()
  const { admission, credential, previous } = await readRevocationBasis(workspaceId, profile)
  if (meshRustRuntime().state.isDeviceRevoked(credential, personId, deviceId)) return
  const current = await readWorkspaceRevisionRecord(workspaceId)
  if (!current?.workspaceEngine || current.revision !== admission.revision) throw new Error("Workspace changed while removing device")
  const bindings = await deviceBindings(workspaceId, personId, profile, current, assertActive)
  const matches = bindings.filter(member => member.device === deviceId)
  if (matches.length !== 1 || matches[0]?.person !== personId) throw new Error("Workspace device binding is unavailable or ambiguous")
  const binding = JSON.stringify([admission.authorityFingerprint, matches[0].epoch])
  if (expectedBinding && binding !== expectedBinding) throw new Error("Workspace device binding changed")
  const signing = await workspaceRecordSigning(profile, workspaceId, async () => {
    assertActive()
    if (await defaultStorage.readWorkspaceRevision(workspaceId) !== current.revision) throw new Error("Workspace device binding changed")
    return current.revision
  }, ["workspace-device-revocation"], payload => {
    if (payload.personId !== personId || payload.deviceId !== deviceId) throw new Error("Workspace device scope changed")
  })
  const record = await createWorkspaceDeviceRevocation(profile, workspaceId, personId, deviceId, admission.heads, [], signing)
  const peers = await peerStore.listPeers(workspaceId)
  const planned = meshRustRuntime().state.planAuthorityMerge({ credential, peers, localPersonId: profile.identity.personId,
    localDeviceId: profile.device.deviceId, nowMs: Date.now(), records: { kind: "deviceRevocations", records: [record] } })
  const projected = authorityFromCredential(planned.credential as WorkspaceMeshCredential)
  const workspace = { id: workspaceId, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId }
  const verified = await localWorkspaceAdmissionAuthority(workspace, { authority: projected, invalid: false })
  const result = await refreshWorkspaceEngineAuthority(workspace, profile, current.workspaceEngine, { verified })
  if (!result) throw new Error("Workspace device revocation was not admitted")
  const intent = { id: crypto.randomUUID(), personId, previous, projected }
  const committed = await commitWorkspaceAuthority(await openWorkspaceJournal(), workspaceId, current.revision, intent,
    result.checkpoint, result.projection, assertActive, checkStorageFailureHook)
  if (!committed.updated) return binding
  await finishPendingAuthority(workspaceId, committed.updated, profile, assertActive)
}

/** Live and offline owners read the same admitted checkpoint without dialing a peer. */
export async function admittedWorkspaceDevices(workspaceId: string, personId: string, profile: LocalProfile, assertActive: () => void) {
  return withWorkspaceMutation(workspaceId, async () => {
    assertActive()
    await assertPeerAuthorityCurrent(workspaceId)
    const current = await readWorkspaceRevisionRecord(workspaceId)
    if (!current) throw new Error("Workspace checkpoint is unavailable")
    const bindings = await deviceBindings(workspaceId, personId, profile, current, assertActive)
    return bindings.map(({ person, device }) => ({ person, device }))
  })
}

async function deviceBindings(workspaceId: string, personId: string, profile: LocalProfile, current: Revision, assertActive: () => void) {
  const runtime = inspectAdmittedWorkspace(workspaceId, current)
  const members = (await runtime.invitationMembers()).map(({ person, device, grant }) => ({ person, device, epoch: grant.payload.accessEpoch ?? 1 }))
  const owner = await runtime.currentAuthority()
  if (owner.currentOwner.personId !== profile.identity.personId || owner.currentOwner.publicKey !== profile.identity.publicKey) throw new Error("Current workspace owner authority is unavailable")
  if (personId === profile.identity.personId) await appendOwnerDevices(members, workspaceId, personId, runtime, assertActive)
  else await appendMemberDevices(members, workspaceId, personId, runtime)
  await assertPeerAuthorityCurrent(workspaceId)
  if (await defaultStorage.readWorkspaceRevision(workspaceId) !== current.revision) throw new Error("Workspace authority changed while reading devices")
  assertActive()
  return members
}

async function appendOwnerDevices(members: DeviceBinding[], workspaceId: string, personId: string,
  runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>, assertActive: () => void) {
  const { requireIdentityAuthorityView } = await import("../identity/identityAuthorityStore")
  const identity = await requireIdentityAuthorityView(personId)
  const receipts = await runtime.samePersonApprovals(identity, assertActive)
  const latest = await requireIdentityAuthorityView(personId)
  if (latest.viewDigest !== identity.viewDigest) throw new Error("Identity authority changed while reading workspace devices")
  for (const { payload } of receipts) {
    if (payload.workspaceId !== workspaceId || payload.personId !== personId || payload.role !== "owner") continue
    if (!members.some(member => member.person === personId && member.device === payload.recipientDeviceId)) {
      members.push({ person: personId, device: payload.recipientDeviceId, epoch: payload.accessEpoch })
    }
  }
}

async function appendMemberDevices(members: DeviceBinding[], workspaceId: string, personId: string,
  runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>) {
  for (const { identity, approval: { payload } } of await runtime.samePersonMemberProofs(personId)) {
    if (identity.personId !== personId || payload.personId !== personId || payload.workspaceId !== workspaceId) continue
    if (!members.some(member => member.person === personId && member.device === payload.recipientDeviceId)) {
      members.push({ person: personId, device: payload.recipientDeviceId, epoch: payload.accessEpoch })
    }
  }
}


export async function finishPendingAuthority(workspaceId: string, current: NonNullable<Awaited<ReturnType<typeof readWorkspaceRevisionRecord>>>,
  profile: LocalProfile, assertActive: () => void) {
  const intent = current.authorityIntent, checkpoint = current.workspaceEngine
  if (!intent || !checkpoint || !current.recoveryPending) throw new Error("Workspace authority intent is unavailable")
  const previous = intent.previous as Awaited<ReturnType<typeof peerStore.getWorkspaceAuthority>>
  const projected = intent.projected as NonNullable<Awaited<ReturnType<typeof peerStore.getWorkspaceAuthority>>>
  const existing = await peerStore.getWorkspaceCredential(workspaceId)
  const member = projected.ownerPersonId !== profile.identity.personId
  const retired = intent.access === "retired" || intent.access === undefined && member
  const credential = member && existing ? { ...projected, transportSecret: existing.transportSecret } : null
  if (member && !credential) throw new Error("Workspace member credential is unavailable")
  await publishVerifiedWorkspaceAuthorityProjection({ workspaceId, revision: current.revision, fingerprint: checkpoint.authorityFingerprint,
    previous, projected, credential, retired, profile, assertActive })
  if (existing) await peerStore.putWorkspaceCredentialProjection({ ...projected, transportSecret: existing.transportSecret })
  await completeWorkspaceAuthorityProjection(await openWorkspaceJournal(), workspaceId, current.revision, intent.id, checkpoint.authorityFingerprint, assertActive)
}

export async function resumePendingWorkspaceAuthority(workspaceId: string, profile: LocalProfile, assertActive: () => void) {
  await withWorkspaceMutation(workspaceId, async () => {
    const current = await readWorkspaceRevisionRecord(workspaceId)
    if (current?.recoveryPending && current.authorityIntent) await finishPendingAuthority(workspaceId, current, profile, assertActive)
  })
}

type AccessNotice = { revocations: unknown[]; deviceRevocations: unknown[]; departures: unknown[] }

async function mergeAccessNotice(credential: WorkspaceMeshCredential, profile: LocalProfile,
  { revocations, deviceRevocations, departures }: AccessNotice) {
  let next = credential
  let revoked = false
  const peers = await peerStore.listPeers(credential.workspaceId)
  const evidence = (values: unknown[]) => values.map(value => {
    const entry = value as { record?: unknown; signer?: unknown }
    if (!entry || !entry.record || !entry.signer) throw new Error("Workspace access notice is invalid")
    return { record: entry.record, authority: entry.signer }
  })
  for (const [kind, records] of [["revocations", revocations], ["deviceRevocations", evidence(deviceRevocations)],
    ["departures", evidence(departures)]] as const) {
    if (!records.length) continue
    const plan = meshRustRuntime().state.planAuthorityMerge({ credential: next, peers, localPersonId: profile.identity.personId,
      localDeviceId: profile.device.deviceId, nowMs: Date.now(), records: { kind, records } })
    next = plan.credential as WorkspaceMeshCredential
    revoked ||= plan.localAccessRevoked
  }
  if (!revoked && (revocations.length || deviceRevocations.length || !departures.length)) throw new Error("Workspace access notice is stale or does not retire this device")
  return { projected: authorityFromCredential(next), revoked }
}

/** Import SDK-verified controls that retire this device or announce a signed participant departure. */
export async function adoptPeerAccessNotice(input: { workspaceId: string; profile: LocalProfile; notice: unknown; assertActive(): void }) {
  const { workspaceId, profile, assertActive } = input
  const notice = input.notice as { revocations?: unknown; deviceRevocations?: unknown; departures?: unknown } | null
  if (!notice || !Array.isArray(notice.revocations) || !Array.isArray(notice.deviceRevocations) || !Array.isArray(notice.departures) ||
      notice.revocations.length + notice.deviceRevocations.length + notice.departures.length === 0) throw new Error("Workspace access notice is invalid")
  const records = structuredClone(notice) as AccessNotice
  return withWorkspaceMutation(workspaceId, async () => {
    assertActive()
    await assertPeerAuthorityCurrent(workspaceId)
    const current = await readWorkspaceRevisionRecord(workspaceId)
    const previous = await peerStore.getWorkspaceAuthority(workspaceId)
    const credential = await peerStore.getWorkspaceCredential(workspaceId)
    if (!current?.workspaceEngine || !previous || !credential || previous.ownerPersonId === profile.identity.personId) {
      throw new Error("Workspace access notice has no current member authority")
    }
    const { projected, revoked } = await mergeAccessNotice(credential, profile, records)
    const workspace = { id: workspaceId, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId }
    const verified = await localWorkspaceAdmissionAuthority(workspace, { authority: projected, invalid: false })
    const result = await refreshWorkspaceEngineAuthority(workspace, profile, current.workspaceEngine, { verified })
    if (!result) throw new Error("Workspace access notice did not advance authority")
    const database = await openWorkspaceJournal()
    const intent = { id: crypto.randomUUID(), personId: profile.identity.personId, previous, projected, access: revoked ? "retired" as const : "active" as const }
    const committed = await commitWorkspaceAuthority(database, workspaceId, current.revision, intent, result.checkpoint, result.projection, assertActive, checkStorageFailureHook)
    if (!committed.updated) throw new Error("Workspace changed while applying access notice")
    await finishPendingAuthority(workspaceId, committed.updated, profile, assertActive)
    return revoked
  })
}
