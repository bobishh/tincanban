import type { WorkspaceAuthorityCommit, WorkspaceCheckpointProjection, WorkspaceGrant } from "@meta-uber/mesh-workspace"
import { BrowserWorkspaceRuntime, readInvitationAuthority, type InvitationAuthorityPlan, type BrowserWorkspaceOptions, type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { sha256Base64Url, type LocalProfile } from "../domain/identity"
import { canonicalizeJson } from "../domain/identityCrypto"
import { resolveLearnedIdentityAccess } from "../domain/identityAuthority"
import { readStoredAttachmentRange, writeStoredAttachmentStream } from "../attachments"
import { checkStorageFailureHook, defaultStorage } from "../storage"
import { withWorkspaceMutation } from "../workspaceMutation"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceRevisionRecord, transactionDone, workspaceRevisionKey, type StoredWorkspaceRevision,
  type WorkspaceEngineCheckpoint } from "../storageJournal"
import { persistRuntimeCheckpoint } from "./workspaceCommit"
import { refreshWorkspaceEngineAuthority } from "./workspaceEngineJournal"
import { evaluateWorkspaceCheckpointInWorker, workspaceCheckpointProjection, type WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"
import { localWorkspaceAdmissionAuthority, workspaceAuthoritySnapshot } from "./changeAuthorization"
import { evaluateWorkspaceInWorker } from "./workspaceEngineWorkerClient"
import { ReplicaProgressConflictError } from "../app/rusty/replicationErrors"
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { authorityFromCredential, type WorkspaceMeshCredential } from "../app/peer/peerStore"
import { peerAdmissionKey } from "../app/peer/workspacePeerAuthorityFence"
import { canonicalAuthorityJson } from "./authorityFingerprint"

const maxCheckpointCasRetries = 6

// Retain at most one hot row across all boards. The durable revision fences
// every reuse, including after another tab changes authority or starts recovery.
let recent: StoredWorkspaceRevision | undefined

async function loadRevision(database: IDBDatabase, workspace: string) {
  const cached = recent
  if (cached?.workspaceId === workspace && cached.revision === await defaultStorage.readWorkspaceRevision(workspace)) return cached
  return readWorkspaceRevisionRecord(workspace, database)
}

type RuntimePorts = Pick<BrowserWorkspaceOptions<WorkspaceDocumentV2>,
  "workspace" | "connect" | "withPeerConnection" | "connectArchive" | "handshake" | "rusty" | "peerBlobs" | "servePeerArchive" |
  "onPeerDeparture" | "onPeerOwnership" | "onPeerSuccession" | "readPeerPayload" | "sendPeerPayload" | "receivePeerPayload" | "onPeerContact" | "onPresenceChecked" |
  "onPeerAccessNotice" | "onGrantUpdated" | "onSuccessionChanged" | "onEffect" | "onError"> & {
  profile: LocalProfile
  assertActive(): void
  notify(): void
  mirror?: WorkspaceEngineConfiguration["mirror"]
  recoveryDigest?: (bytes: string) => string
  archiveAuthority?: unknown
  accessEpoch?: number
}

type WritableRuntime = RuntimePorts & { readOnly?: false; genesisOwner: string; restore?: boolean;
  invitationAuthority?: InvitationAuthorityPlan; invitationRevision?: string | null; invitationAdmission?: string }
type ReadOnlyMirror = RuntimePorts & { readOnly: true; mirror: NonNullable<RuntimePorts["mirror"]> }
type RuntimeInput = WritableRuntime | ReadOnlyMirror

type AuthoritySnapshot = { workspaceId: string; genesisOwner: unknown; genesisEpoch: number; expectedCurrentOwner: unknown;
  ownershipTransfers: Array<{ payload: { epoch: number } }>; successionClaims: Array<{ payload: { epoch: number } }>;
  revocations: unknown[]; deviceRevocations: Array<{ record: unknown; signer: unknown }>;
  departures: Array<{ record: unknown; authority: unknown }>; document: unknown[] }

function snapshotEvidence(raw: unknown, workspace: string) {
  const value = raw as AuthoritySnapshot
  if (!value || value.workspaceId !== workspace || !Array.isArray(value.document) || value.document.length !== 0 ||
      ![value.ownershipTransfers, value.successionClaims, value.revocations, value.deviceRevocations, value.departures].every(Array.isArray)) {
    throw new Error("Workspace authority transition is invalid")
  }
  return { genesisOwner: value.genesisOwner, genesisEpoch: value.genesisEpoch, currentOwner: value.expectedCurrentOwner,
    currentEpoch: [...value.ownershipTransfers, ...value.successionClaims].reduce((epoch, record) => Math.max(epoch, record.payload.epoch), value.genesisEpoch),
    ownershipTransfers: value.ownershipTransfers, successionClaims: value.successionClaims, revocations: value.revocations,
    deviceRevocations: value.deviceRevocations, departures: value.departures }
}

/** Network effects and local edits share the workspace revision in the browser journal. */
export async function openBrowserWorkspaceEngine(input: RuntimeInput) {
  const { workspace, assertActive, notify, connect, handshake, rusty, peerBlobs, onError } = input
  const projected = !input.readOnly && (await defaultStorage.readAdmittedEditorState(workspace)).current
  if (!projected && !input.readOnly) {
    const pending = await readWorkspaceRevisionRecord(workspace)
    if (pending?.recoveryPending && pending.authorityIntent) {
      const { resumePendingWorkspaceAuthority } = await import("../app/peer/workspaceOwnerRevocation")
      await resumePendingWorkspaceAuthority(workspace, input.profile, assertActive)
    }
  }
  const database = await openWorkspaceJournal()
  let invitationAccepted = false
  const load = async () => {
    if (input.readOnly) return readMirrorCheckpoint(database, input)
    const result = await prepareCheckpoint(database, input, 0, invitationAccepted)
    if (result?.workspaceEngine && input.invitationAuthority) invitationAccepted = true
    return result
  }
  const read = () => input.readOnly ? load() : withWorkspaceMutation(workspace, load)
  // Read-only ranges validate the current device and mirror on their first storage read.
  const needsPreparation = !input.readOnly && (!projected || input.mirror || input.invitationAuthority)
  if (needsPreparation && !(await read())?.workspaceEngine) return
  let consecutiveCasConflicts = 0
  const storage: WorkspaceCheckpointStore = {
    supportsAuthorityCommit: true,
    readRevision: () => withWorkspaceMutation(workspace, async () => {
      assertActive()
      const revision = await defaultStorage.readWorkspaceRevision(workspace)
      assertActive()
      return revision
    }),
    async readBlobAccessRevision() {
      assertActive()
      const tx = database.transaction("revisions", "readonly")
      const done = transactionDone(tx)
      const projection = await workspaceRevisionKey(tx, workspace, "editorProjection")
      await done
      assertActive()
      if (!projection) throw new Error("Workspace attachment access is pending")
      return JSON.stringify([projection[1], projection[2]])
    },
    async read() {
      assertActive()
      const current = await read()
      assertActive()
      if (!current?.workspaceEngine) {
        throw new Error("Workspace engine configuration changed")
      }
      if (!input.readOnly) recent = current
      return { revision: current.revision, bytes: current.workspaceEngine.bytes, configuration: current.workspaceEngine.configuration,
        authorityFingerprint: current.workspaceEngine.authorityFingerprint }
    },
    async compareAndSet(revision, bytes, projection, reviewPending, _receipt, _peerAck, authorityChange) {
      if (input.readOnly) throw new Error("Mirror range reads cannot update the workspace checkpoint")
      const matched = await withWorkspaceMutation(workspace, async () => {
        assertActive()
        if (authorityChange) {
          if (!projection) throw new Error("Workspace departure projection is unavailable")
          return commitPeerAuthority(database, input, revision, bytes, projection, reviewPending, authorityChange)
        }
        // Authority writes advance this revision under the same workspace lock.
        if (recent?.workspaceId === workspace && recent.revision === revision && recent.workspaceEngine?.bytes === bytes &&
            recent.editorHeads && (!projection || projection.heads.join() === recent.editorHeads.join()) &&
            await defaultStorage.readWorkspaceRevision(workspace) === revision) {
          assertActive()
          consecutiveCasConflicts = 0
          return true
        }
        const result = await persistRuntimeCheckpoint(database, workspace, revision,
          { kind: "advance", bytes, projection, reviewPending, checkWrite: checkStorageFailureHook }, assertActive)
        if (result.matched) {
          if (result.updated) recent = result.updated
          consecutiveCasConflicts = 0
          return true
        }
        if (++consecutiveCasConflicts >= maxCheckpointCasRetries) {
          consecutiveCasConflicts = 0
          throw new ReplicaProgressConflictError()
        }
        return false
      })
      if (matched && authorityChange) {
        const { resumePendingWorkspaceAuthority } = await import("../app/peer/workspaceOwnerRevocation")
        await resumePendingWorkspaceAuthority(workspace, input.profile, assertActive)
      }
      return matched
    },
  }
  assertActive()
  return new BrowserWorkspaceRuntime<WorkspaceDocumentV2>({
    workspace, config: null, initialSnapshot: null,
    policy: { evaluateWorkspace: evaluateWorkspaceInWorker, recoveryDigest: input.recoveryDigest }, storage,
    blobs: {
      readRange: readStoredAttachmentRange,
      putStream: (descriptor, source) => writeStoredAttachmentStream(descriptor, source, assertActive),
    },
    connect, withPeerConnection: input.withPeerConnection, connectArchive: input.connectArchive, handshake, rusty, peerBlobs,
    servePeerArchive: input.servePeerArchive,
    onPeerDeparture: input.onPeerDeparture, onPeerOwnership: input.onPeerOwnership, onPeerSuccession: input.onPeerSuccession, onEffect: input.onEffect,
    readPeerPayload: input.readPeerPayload, sendPeerPayload: input.sendPeerPayload, receivePeerPayload: input.receivePeerPayload,
    authorizePeerAuthors: async authors => {
      const guard = await resolveLearnedIdentityAccess(authors.map(([personId, deviceId]) => ({ personId, deviceId })))
      await guard()
    },
    onPeerContact: input.onPeerContact, onPresenceChecked: input.onPresenceChecked, onPeerAccessNotice: input.onPeerAccessNotice, onGrantUpdated: input.onGrantUpdated,
    onSuccessionChanged: input.onSuccessionChanged,
    onError, onInvalidate: notify, pollPeersOnly: true, projectEditor: true,
  })
}

export function workspaceMirrorScope(config: BlindReplicaConfig): NonNullable<RuntimePorts["mirror"]> {
  const history = {
    ...Object.fromEntries(Object.entries(config.historicalContentKeys ?? {}).map(([epoch, key]) => [epoch, [Array.from(decodeBlindBytes(key))]])),
    ...Object.fromEntries(Object.entries(config.historicalContentKeyVariants ?? {})
      .map(([epoch, keys]) => [epoch, keys.map(key => Array.from(decodeBlindBytes(key)))])),
  }
  return { scopeId: config.scopeId, keyEpoch: config.keyEpoch, servicePublicKey: config.servicePublicKey, policyRevision: config.policyRevision,
    key: Array.from(decodeBlindBytes(config.contentKey)), history }
}

export async function assertWorkspaceMirrorSnapshotConfirmed(config: BlindReplicaConfig): Promise<void> {
  const { workspaceId: workspace } = config
  const saved = (await readWorkspaceRevisionRecord(workspace))?.workspaceEngine
  const scope = saved && (JSON.parse(saved.configuration) as WorkspaceEngineConfiguration).mirror
  const expected = workspaceMirrorScope(config)
  if (!saved || !scope || scope.keyEpoch !== expected.keyEpoch) throw new Error("Workspace mirror key epoch is not active")
  assertMirrorBinding(scope, expected)
  const { mirror } = await evaluateWorkspaceCheckpointInWorker(saved.configuration, null, saved.bytes, { type: "inspect", metadataOnly: true })
  if (!mirror?.hasConfirmedSnapshot || mirror.hasPendingWrites) {
    throw new Error("Fresh-epoch workspace snapshot has not been acknowledged")
  }
}

async function readMirrorCheckpoint(database: IDBDatabase, { workspace, profile, mirror, assertActive }: ReadOnlyMirror) {
  const row = await readWorkspaceRevisionRecord(workspace, database)
  assertActive()
  if (row?.recoveryPending) throw new Error("Workspace recovery is pending")
  if (!row?.workspaceEngine) return
  const config = JSON.parse(row.workspaceEngine.configuration) as WorkspaceEngineConfiguration
  if (config.localPerson !== profile.identity.personId || config.localDevice !== profile.device.deviceId) {
    throw new Error("Workspace checkpoint belongs to a different device")
  }
  if (config.mirror) assertMirrorBinding(config.mirror, mirror)
  return { ...row, workspaceEngine: { ...row.workspaceEngine, configuration: JSON.stringify({ ...config, mirror }) } }
}

export async function detachBrowserWorkspaceMirror(workspace: string, scope: string, assertActive: () => void): Promise<void> {
  const database = await openWorkspaceJournal()
  for (let attempt = 0; attempt < maxCheckpointCasRetries; attempt++) {
    assertActive()
    const saved = await readWorkspaceRevisionRecord(workspace, database)
    if (!saved?.workspaceEngine) return
    const previous = JSON.parse(saved.workspaceEngine.configuration) as WorkspaceEngineConfiguration
    if (previous.mirror?.scopeId !== scope) return
    delete previous.mirror
    const configuration = JSON.stringify(previous)
    const result = await evaluateWorkspaceCheckpointInWorker(configuration, null, saved.workspaceEngine.bytes,
      { type: "dispatch", event: { type: "mirrorDetached" } })
    const checkpoint = { ...saved.workspaceEngine, configuration, bytes: result.checkpoint, reviewPending: result.reviewPending }
    const { matched } = await persistRuntimeCheckpoint(database, workspace, saved.revision,
      { kind: "advance", ...checkpoint, checkWrite: checkStorageFailureHook }, assertActive)
    if (matched) return
  }
  throw new ReplicaProgressConflictError()
}

async function prepareCheckpoint(database: IDBDatabase, input: WritableRuntime, attempt = 0, invitationAccepted = false): Promise<StoredWorkspaceRevision | undefined> {
  if (attempt >= maxCheckpointCasRetries) throw new ReplicaProgressConflictError()
  const { workspace } = input
  const first = await loadRevision(database, workspace)
  if (first?.recoveryPending) throw new Error("Workspace recovery is pending")
  const checkpoint = first?.workspaceEngine
  const invitation = !invitationAccepted && input.invitationAuthority ? await invitationBinding(input) : undefined
  if (invitation && await matchesInvitation(input, first, invitation)) return first
  if (!first || !checkpoint) return input.restore ? openEmptyCheckpoint(database, input, first?.revision, attempt, invitation) : first
  return refreshCheckpoint(database, input, first, checkpoint, attempt, invitationAccepted, invitation)
}

async function refreshCheckpoint(database: IDBDatabase, input: WritableRuntime, first: StoredWorkspaceRevision,
  checkpoint: WorkspaceEngineCheckpoint, attempt: number, invitationAccepted: boolean, invitation?: InvitationBinding): Promise<StoredWorkspaceRevision | undefined> {
  const { workspace, profile, genesisOwner, assertActive } = input
  const refreshed = await refreshWorkspaceEngineAuthority({ id: workspace, ownerPersonId: genesisOwner }, profile, checkpoint,
    { accessEpoch: invitationAccepted ? undefined : input.accessEpoch, verified: invitation?.verified,
      reconnection: invitation?.grant ? { grant: invitation.grant, binding: await grantBinding(invitation.grant) } : undefined })
  assertActive()
  const nextCheckpoint = await prepareMirrorCheckpoint(refreshed?.checkpoint ?? checkpoint, input)
  if (nextCheckpoint === checkpoint && first.editorHeads) return first
  const projection = refreshed?.projection ?? (!first.editorHeads
    ? workspaceCheckpointProjection(await evaluateWorkspaceCheckpointInWorker(nextCheckpoint.configuration, null, nextCheckpoint.bytes, { type: "inspectEditor" }))
    : undefined)
  assertActive()
  const { matched, updated } = await persistRuntimeCheckpoint(database, workspace, first.revision,
    { kind: "advance", ...nextCheckpoint, invitationId: invitation?.id, projection, checkWrite: checkStorageFailureHook }, assertActive)
  if (!matched) return prepareCheckpoint(database, input, attempt + 1, invitationAccepted)
  if (!updated) return first
  input.notify()
  return updated
}

async function prepareMirrorCheckpoint(checkpoint: WorkspaceEngineCheckpoint, { mirror, rusty, archiveAuthority }: RuntimeInput) {
  if (!mirror) return checkpoint
  const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const previous = config.mirror
  if (canonicalizeJson(previous ?? null) === canonicalizeJson(mirror)) return checkpoint
  if (previous) assertMirrorBinding(previous, mirror)
  const configuration = JSON.stringify({ ...config, mirror, archiveAuthority: archiveAuthority ?? config.archiveAuthority })
  const send = !!rusty?.access.writeToken
  const event = previous && previous.keyEpoch < mirror.keyEpoch ? { type: "mirrorRekey", previousEpoch: previous.keyEpoch, send }
    : !previous && send ? { type: "mirrorSnapshot" } : undefined
  if (!event) return { ...checkpoint, configuration }
  const result = await evaluateWorkspaceCheckpointInWorker(configuration, null, checkpoint.bytes, { type: "dispatch", event })
  return { ...checkpoint, configuration, bytes: result.checkpoint, reviewPending: result.reviewPending }
}

export function assertMirrorBinding(previous: NonNullable<RuntimeInput["mirror"]>, mirror: NonNullable<RuntimeInput["mirror"]>) {
  if (previous.scopeId !== mirror.scopeId || previous.servicePublicKey !== mirror.servicePublicKey ||
      previous.policyRevision > mirror.policyRevision || previous.keyEpoch > mirror.keyEpoch ||
      previous.keyEpoch === mirror.keyEpoch && canonicalizeJson(previous.key) !== canonicalizeJson(mirror.key)) {
    throw new Error("Workspace has a different Rusty scope or key")
  }
}

async function openEmptyCheckpoint(database: IDBDatabase, input: WritableRuntime,
  expectedRevision: string | undefined, attempt: number, binding?: InvitationBinding): Promise<StoredWorkspaceRevision | undefined> {
  const { workspace, profile, genesisOwner, assertActive, mirror, archiveAuthority } = input
  const { authority, archiveAuthority: localArchiveAuthority, fingerprint } = binding?.verified ??
    await localWorkspaceAdmissionAuthority({ id: workspace, ownerPersonId: genesisOwner })
  const { currentEpoch, snapshot: empty } = workspaceAuthoritySnapshot(workspace, authority)
  const localGrantBinding = binding?.grant ? await grantBinding(binding.grant) : null
  const configuration = JSON.stringify({ localPerson: profile.identity.personId, localDevice: profile.device.deviceId,
    localAccessEpoch: input.accessEpoch ?? localGrantBinding?.epoch ?? currentEpoch, localGrant: localGrantBinding, mirror, archiveAuthority: archiveAuthority ?? localArchiveAuthority })
  const result = await evaluateWorkspaceCheckpointInWorker(configuration, { empty }, undefined, { type: "inspect" })
  assertActive()
  checkStorageFailureHook()
  const checkpoint = { authorityFingerprint: fingerprint, configuration, bytes: result.checkpoint, reviewPending: result.reviewPending,
    ...(binding ? { invitationId: binding.id } : {}) }
  const { updated } = await persistRuntimeCheckpoint(database, workspace, expectedRevision ?? null,
    { kind: "initialize", checkpoint }, assertActive)
  if (!updated && input.invitationAuthority) throw new Error("Workspace authority changed during invitation")
  return updated ?? prepareCheckpoint(database, input, attempt + 1)
}

async function invitationBinding(input: WritableRuntime) {
  const plan = readInvitationAuthority(input.invitationAuthority!)
  if (plan.credential.workspaceId !== input.workspace || plan.localPersonId !== input.profile.identity.personId ||
      plan.localDeviceId !== input.profile.device.deviceId) throw new Error("Invitation authority does not match the current workspace identity")
  const verified = await localWorkspaceAdmissionAuthority({ id: input.workspace, ownerPersonId: input.genesisOwner },
    { authority: authorityFromCredential(plan.credential as WorkspaceMeshCredential), invalid: false })
  const id = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson({ fingerprint: verified.fingerprint, workspace: input.workspace,
    person: plan.localPersonId, device: plan.localDeviceId, routes: plan.routes, revision: input.invitationRevision })))
  return { id, verified, grant: (plan.credential as WorkspaceMeshCredential).localGrant as WorkspaceGrant | undefined }
}

async function commitPeerAuthority(database: IDBDatabase, input: WritableRuntime, revision: string | number | null,
  bytes: string, projection: WorkspaceCheckpointProjection, reviewPending: boolean | undefined, change: WorkspaceAuthorityCommit) {
  const { workspace, profile, assertActive } = input
  const { commitWorkspaceAuthority } = await import("./workspaceCommit")
  const basis = await peerAuthorityBasis(database, workspace, revision)
  if (!basis) return false
  const { current, previous, credential, doc, active } = basis
  const after = verifyPeerControls(change, workspace, active.authority)
  const next = after ? projectPeerControls(credential, after) : credential
  let configuration = current.workspaceEngine.configuration
  if (change.grantUpdate) {
    const updated = await applyGrantUpdate(input, credential, change.grantUpdate, configuration)
    if (!updated) {
      if (after || bytes !== current.workspaceEngine.bytes) throw new Error("Workspace grant retry differs from committed checkpoint")
      return true
    }
    configuration = updated
  }
  const projected = authorityFromCredential(change.grantUpdate ? { ...next, localGrant: change.grantUpdate.grant } : next)
  const verified = await localWorkspaceAdmissionAuthority(doc, { authority: projected, invalid: false })
  if (after && canonicalAuthorityJson(verified.authority) !== canonicalAuthorityJson(after)) throw new Error("Workspace authority transition does not match checkpoint")
  const checkpoint = { ...current.workspaceEngine, configuration, bytes, authorityFingerprint: verified.fingerprint, reviewPending }
  const intent = { id: await sha256Base64Url(new TextEncoder().encode(canonicalAuthorityJson(change))),
    personId: profile.identity.personId, previous, projected, access: after && change.localRetired ? "retired" as const : "active" as const }
  const result = await commitWorkspaceAuthority(database, workspace, current.revision, intent, checkpoint, projection, assertActive, checkStorageFailureHook)
  return result.matched
}

async function peerAuthorityBasis(database: IDBDatabase, workspace: string, revision: string | number | null) {
  const { peerStore } = await import("../app/peer/peerStore")
  const { assertPeerAuthorityCurrent } = await import("../app/peer/workspacePeerAuthorityFence")
  await assertPeerAuthorityCurrent(workspace)
  const current = await readWorkspaceRevisionRecord(workspace, database)
  if (!current?.workspaceEngine || current.revision !== revision) return
  const previous = await peerStore.getWorkspaceAuthority(workspace)
  const credential = await peerStore.getWorkspaceCredential(workspace)
  if (!previous || !credential) return
  const doc = { id: workspace, ownerPersonId: previous.genesisOwnerPersonId ?? previous.ownerPersonId }
  const active = await localWorkspaceAdmissionAuthority(doc, { authority: previous, invalid: false })
  if (active.fingerprint !== current.workspaceEngine.authorityFingerprint) throw new Error("Workspace authority changed before transition")
  return { current: { revision: current.revision, workspaceEngine: current.workspaceEngine }, previous, credential, doc, active }
}

function verifyPeerControls(change: WorkspaceAuthorityCommit, workspace: string, authority: unknown) {
  if (change.before === undefined && change.after === undefined) return
  const before = snapshotEvidence(change.before, workspace)
  const after = snapshotEvidence(change.after, workspace)
  if (canonicalAuthorityJson(authority) !== canonicalAuthorityJson(before)) throw new Error("Workspace authority changed before transition")
  for (const field of ["currentOwner", "ownershipTransfers", "successionClaims"] as const) {
    if (canonicalAuthorityJson(before[field]) !== canonicalAuthorityJson(after[field])) {
      throw new Error("Workspace ownership transition requires verified ownership commit")
    }
  }
  if (typeof change.localRetired !== "boolean") throw new Error("Workspace authority retirement state is unavailable")
  return after
}

function projectPeerControls(credential: WorkspaceMeshCredential, after: ReturnType<typeof snapshotEvidence>): WorkspaceMeshCredential {
  const catalog = credential.catalog && typeof credential.catalog === "object" && !Array.isArray(credential.catalog)
    ? credential.catalog : {}
  return { ...credential, catalog: { ...catalog, ownershipTransfers: after.ownershipTransfers,
    successionClaims: after.successionClaims, revocations: after.revocations,
    deviceRevocations: after.deviceRevocations.map(({ record, signer }) => ({ record, authority: signer })),
    departures: after.departures } }
}

async function grantBinding(grant: WorkspaceGrant) {
  return { hash: await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(grant))),
    role: grant.payload.role, epoch: grant.payload.accessEpoch ?? 1 }
}

async function applyGrantUpdate(input: WritableRuntime, credential: WorkspaceMeshCredential,
  { previous, grant }: NonNullable<WorkspaceAuthorityCommit["grantUpdate"]>, configuration: string) {
  const config = JSON.parse(configuration) as WorkspaceEngineConfiguration
  const storedGrant = canonicalAuthorityJson(credential.localGrant ?? null)
  const retry = storedGrant === canonicalAuthorityJson(grant)
  if (!retry && (storedGrant !== canonicalAuthorityJson(previous) ||
      grant.payload.workspaceId !== input.workspace || grant.payload.personId !== input.profile.identity.personId)) {
    throw new Error("Workspace grant changed before update")
  }
  const expected = await grantBinding(retry ? grant : previous)
  if (config.localGrant?.hash !== expected.hash || config.localGrant.role !== expected.role ||
      config.localGrant.epoch !== expected.epoch || config.localAccessEpoch !== expected.epoch) {
    throw new Error(retry ? "Workspace grant retry differs from committed checkpoint" : "Workspace grant checkpoint binding changed")
  }
  if (retry) return
  const localGrant = await grantBinding(grant)
  return JSON.stringify({ ...config, localAccessEpoch: localGrant.epoch, localGrant })
}

type InvitationBinding = Awaited<ReturnType<typeof invitationBinding>>

async function invitationBasisCurrent(input: WritableRuntime, first: StoredWorkspaceRevision | undefined, binding: InvitationBinding) {
  if ((first?.revision ?? null) === input.invitationRevision) return true
  // Rusty can advance its cursor while an owner enrolls another device.
  // Compare the admitted basis under the mutation lock, then CAS against the latest revision.
  if (!first || !input.invitationAdmission || binding.grant) return false
  const admission = await readWorkspaceAdmission(input.workspace)
  return admission?.revision === first.revision && peerAdmissionKey(admission) === input.invitationAdmission
}

async function matchesInvitation(input: WritableRuntime, first: StoredWorkspaceRevision | undefined, binding: InvitationBinding) {
  const checkpoint = first?.workspaceEngine
  const current = await invitationBasisCurrent(input, first, binding)
  if (checkpoint && checkpoint.authorityFingerprint === binding.verified.fingerprint && (checkpoint.invitationId === binding.id || current)) {
    const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
    if (config.localPerson === input.profile.identity.personId && config.localDevice === input.profile.device.deviceId) return true
  }
  if (!current) throw new Error("Workspace authority changed during invitation")
  if (checkpoint) assertInvitationTransition(input, binding, checkpoint)
  return false
}


// The same device can enroll or refresh its verified owner's signing chain.
// Replacing a revoked device requires a fresh grant and the SDK reconnect path.
function assertInvitationTransition(input: WritableRuntime, binding: InvitationBinding, checkpoint: WorkspaceEngineCheckpoint) {
  const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const { identity, device } = input.profile
  const { currentOwner } = binding.verified.authority
  if (binding.grant && config.localPerson === identity.personId && config.localDevice !== device.deviceId) return
  if (config.localDevice !== device.deviceId ||
      currentOwner.personId !== identity.personId || currentOwner.publicKey !== identity.publicKey || binding.grant) {
    throw new Error("Workspace invitation requires an authority update through the engine")
  }
}
