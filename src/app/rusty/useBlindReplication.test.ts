import type * as ManagementClient from "./rustyManagementClient"
import type * as ConflictWorkflow from "./replicaCredentialConflictWorkflow"
import * as fc from "fast-check"
import type * as Automerge from "@automerge/automerge"
import type * as StorageJournal from "../../storageJournal"
import { afterEach, expect, it, vi } from "vitest"
import { nextTick, reactive, ref, shallowRef } from "vue"
import type * as Vue from "vue"
import type { ReadAttachmentSource } from "./attachmentReplicationTypes"
import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { bootstrapIdentity, resetIdentityStorageForTest, type LocalProfile } from "../../domain/identity"
import type { BlindReplicaConfig, IdentityReplicaConfig } from "../../product-replica/config"
import { readLocal } from "../../localDb"
import { getReplicaConfigurations, setReplicaPreference, privateReplicaStateStorageKey } from "./privateReplicaRepository"
import { identityDevicePreferencesChanged } from "../identity/identityDevicePreferenceEvents"
import { visibleReplicationPollMs } from "./privateReplicationTriggers"
import { replicaKey, replicaStatus } from "./replicationHealth"
import { rustyRequestFailure } from "./replicationErrors"
import type { ChatChange } from "../../chat/service"
import type * as ChatService from "../../chat/service"

const runtime = vi.hoisted(() => ({
  cleanup: [] as Array<() => void>,
  chatListeners: new Set<(event: ChatChange) => void>(),
  calls: [] as Array<{ purpose: string; config: unknown; profile?: LocalProfile; guard: () => void }>,
  identityInitialPushes: [] as IdentityReplicaConfig[],
  replicaOperations: [] as string[],
  identitySync: vi.fn(async () => true),
  identityInitialPush: vi.fn(async () => true),
  downloading: undefined as (() => void) | undefined,
  workspaceSync: vi.fn<(config: BlindReplicaConfig) => Promise<boolean>>().mockResolvedValue(true),
  maintenance: vi.fn<(app: unknown, config: BlindReplicaConfig, guard: () => void, reload: () => Promise<void>) => Promise<void>>().mockResolvedValue(undefined),
  provision: vi.fn(),
  migrate: vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  revokeIdentityDevice: vi.fn<(app: unknown, origin: string, deviceId: string, guard: () => void) => Promise<void>>().mockResolvedValue(undefined),
  recoverConflict: vi.fn<(app: unknown, origin: string, scopeId: string, workspaceId: string, guard: () => void) => Promise<void>>().mockResolvedValue(undefined),
  readRustyStatus: vi.fn<(...args: unknown[]) => Promise<{ capability: undefined }>>().mockResolvedValue({ capability: undefined }),
  scopeApproval: vi.fn(async (_config: unknown, _profile: unknown, _revoked: boolean, options: { confirmed?: (receipt: unknown) => Promise<void> }) => { await options.confirmed?.({}); return 1 }),
  retainHistory: vi.fn(async () => {}),
  compactHistory: vi.fn<(workspaceId: string) => Promise<void>>().mockResolvedValue(undefined),
  historyPressure: undefined as { baselineId: string | null; admittedChanges: number; encodedBytes: number; archiveRequired: boolean } | undefined,
  writer: vi.fn(async (_app: unknown, config: BlindReplicaConfig, guard: () => void) => { guard(); return config }),
  fetchAttachment: vi.fn<(app: unknown, workspaceId: string, descriptor: BlobDescriptor,
    ensureCurrent: () => void, fallback?: ReadAttachmentSource) => Promise<Uint8Array | undefined>>(),
}))
vi.mock("../../chat/service", async original => ({
  ...await original<typeof ChatService>(),
  subscribeChat: (listener: (event: ChatChange) => void) => {
    runtime.chatListeners.add(listener)
    return () => { runtime.chatListeners.delete(listener) }
  },
}))
vi.mock("../../runtime/workspaceAttachmentDelivery", () => ({ fetchWorkspaceAttachment: runtime.fetchAttachment }))
vi.mock("vue", async original => ({ ...await original<typeof Vue>(),
  onBeforeUnmount: (cleanup: () => void) => { runtime.cleanup.push(cleanup) },
}))
vi.mock("../identity/identityReplicaStore", () => ({ createIdentityReplica: (config: IdentityReplicaConfig, profile: LocalProfile, guard: () => void) => {
  runtime.calls.push({ purpose: "identity", config: structuredClone({ ...config }), profile, guard })
  return {
    push: async () => { runtime.replicaOperations.push("identity-initial-push"); runtime.identityInitialPushes.push(structuredClone(config));
      guard(); const result = await runtime.identityInitialPush(); guard(); return result },
    sync: async () => { runtime.replicaOperations.push("identity-sync"); guard(); const result = await runtime.identitySync(); guard(); return result },
  }
} }))
vi.mock("../../runtime/workspaceHistoryCompaction", () => ({ compactWorkspaceHistory: async (input: { workspaceId: string }) => runtime.compactHistory(input.workspaceId) }))
vi.mock("../../runtime/workspaceDocumentWorkerClient", () => ({ readStoredWorkspaceMirrorAttachments: async () => null }))
vi.mock("./workspaceSyncAccess", () => ({ workspaceSyncAccess: async (app: { getCurrentProfile: () => LocalProfile }, config: BlindReplicaConfig, guard: () => void) => ({
  profile: app.getCurrentProfile(), authority: { ownerPersonId: app.getCurrentProfile().identity.personId }, mirror: {},
  rusty: { access: config, fetch }, ensureCurrent: async () => { guard() }, run: (fn: () => Promise<unknown>) => fn() }) }))
vi.mock("./provisionIdentityReplica", () => ({ provisionIdentityReplica: runtime.provision }))
vi.mock("./rustyDeviceAccess", () => ({ migrateRustyDeviceAccess: (...args: unknown[]) => runtime.migrate(...args) }))
vi.mock("./rustyCredentialTransition", () => ({ revokeRustyIdentityDevice: (...args: Parameters<typeof runtime.revokeIdentityDevice>) => runtime.revokeIdentityDevice(...args) }))
vi.mock("./replicaCredentialConflictWorkflow", async original => ({
  ...await original<typeof ConflictWorkflow>(),
  recoverRustyCredentialConflict: (...args: Parameters<typeof runtime.recoverConflict>) => runtime.recoverConflict(...args),
}))
vi.mock("./rustyManagementClient", async original => ({
  ...await original<typeof ManagementClient>(),
  readRustyManagementStatus: (...args: unknown[]) => runtime.readRustyStatus(...args),
}))
vi.mock("./rustyEnrollment", () => ({ approveRustyScope: runtime.scopeApproval }))
vi.mock("../../storageJournal", async original => ({ ...await original<typeof StorageJournal>(),
  readWorkspaceAdmission: async () => ({ revision: "test-revision", authorityFingerprint: "test-authority" }),
  readWorkspaceRevisionRecord: async () => ({ revision: "test-revision", workspaceEngine: { authorityFingerprint: "test-authority" } }) }))
vi.mock("./workspaceReplicaRemovalArchive", () => ({
  captureArchiveForReplicaRemoval: async () => ({ checkpointRevision: "test-revision", authorityFingerprint: "test-authority", activeArchive: null, lineage: [] }),
  retainArchiveBeforeReplicaRemoval: runtime.retainHistory,
  verifyRetainedArchiveBeforeReplicaRemoval: async () => {},
}))
vi.mock("../../runtime/browserWorkspaceEngine", () => ({ detachBrowserWorkspaceMirror: vi.fn(),
  openBrowserWorkspaceEngine: async (options: { rusty: { access: BlindReplicaConfig }; assertActive: () => void }) => ({
    syncMirror: async (_send: boolean, _files: unknown, downloading?: () => void) => {
      runtime.downloading = downloading
      const config = options.rusty.access, guard = options.assertActive
      runtime.calls.push({ purpose: "workspace", config: structuredClone({ ...config }), guard })
      runtime.replicaOperations.push("workspace-sync")
      guard(); const complete = await runtime.workspaceSync(config); guard()
      return { complete, checked: complete, unavailableBlobs: new Set<string>(), confirmedBlobs: new Set<string>() }
    },
    historyPressure: async () => runtime.historyPressure ?? { baselineId: null, admittedChanges: 0, encodedBytes: 0, archiveRequired: false },
  }) }))
// Controller effects are isolated; persistence-before-revoke is covered at replicaConnections and real Native boundaries.



import { useBlindReplication } from "./useBlindReplication"
import { RustyPermissionMigrationRequiredError } from "./rustyPermissionMigration"

function holdNextMirror() {
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<boolean>()
  runtime.workspaceSync.mockImplementationOnce(() => { started.resolve(); return pending.promise })
  return { started: started.promise, release: () => pending.resolve(true) }
}

it("Given background Rusty sync is pending, when an owner requests recovery, then keep controls actionable and run recovery once after that pass", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const { started, release } = holdNextMirror()
  const controller = f.start()
  try {
    await started
    expect(controller.actionBusy?.value ?? controller.busy.value).toBe(false)
    const requested = controller.recoverCredentialConflict(f.workspace.origin, f.workspace.scopeId, f.workspace.workspaceId)
    expect(controller.actionBusy.value).toBe(true)
    expect(runtime.recoverConflict).not.toHaveBeenCalled()
    const edited = controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
    release()
    await Promise.all([requested, edited])
    expect(runtime.recoverConflict).toHaveBeenCalledOnce()
    expect(controller.actionBusy.value).toBe(false)
  } finally { release() }
})

it("Given a manual Rusty action is waiting for an active pass, when the board changes and the action fails, then retry the board without waiting for polling", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const active = Promise.withResolvers<boolean>()
  runtime.workspaceSync.mockReturnValueOnce(active.promise)
  runtime.recoverConflict.mockRejectedValueOnce(new Error("Recovery failed"))
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledOnce())
    const recovery = expect(controller.recoverCredentialConflict(f.workspace.origin, f.workspace.scopeId, f.workspace.workspaceId))
      .rejects.toThrow("Recovery failed")
    expect(controller.actionBusy.value).toBe(true)
    void controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
    active.resolve(true)
    await recovery
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(2), { timeout: 500 })
  } finally { active.resolve(true) }
})

it("Given an identity sync captured the prior profile revision, when the owner requests Sync now during that pass, then wait for a fresh upload of the current revision", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  let profileRevision = "before-photo-update"
  const capturedRevisions: string[] = []
  let release!: () => void
  runtime.identitySync.mockImplementationOnce(async () => {
    capturedRevisions.push(profileRevision)
    await new Promise<boolean>(resolve => { release = () => resolve(true) })
    return true
  })
  runtime.identitySync.mockImplementation(async () => { capturedRevisions.push(profileRevision); return true })
  const controller = f.start()
  let requested: Promise<void> | undefined
  try {
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    expect(capturedRevisions).toEqual(["before-photo-update"])
    profileRevision = "after-photo-update"
    requested = controller.syncNow()
    release()
    await requested
    expect(capturedRevisions).toEqual(["before-photo-update", "after-photo-update"])
  } finally {
    release?.()
    await requested?.catch(() => {})
  }
})

it("Given a manual check encounters denied access, when a queued sync starts, then keep the manual result until the retry returns", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  const queued = Promise.withResolvers<boolean>()
  const retryStarted = Promise.withResolvers<void>()
  const readStatus = () => replicaStatus(f.workspace, controller.statuses.value[replicaKey(f.workspace)], Date.now())
  try {
    await vi.waitFor(() => expect(readStatus()).toBe("Synced"))
    await controller.syncNow()
    runtime.workspaceSync.mockImplementationOnce(async () => {
      void controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
      throw rustyRequestFailure(new Error("Access denied"), 403)
    }).mockImplementationOnce(() => { retryStarted.resolve(); return queued.promise })
    const report = vi.fn(() => readStatus())

    await controller.syncNow(report)

    expect(report).toHaveReturnedWith("Access required")
    await retryStarted.promise
    expect(readStatus()).toBe("Access required")
    queued.resolve(true)
    await vi.waitFor(() => expect(readStatus()).toBe("Synced"))
  } finally { queued.resolve(true) }
})

it.each(["workspace", "identity"] as const)("Given recovery is queued behind sync, when the %s changes, then reject the old request without a recovery write", async changed => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  let release!: () => void
  runtime.workspaceSync.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    const requested = controller.recoverCredentialConflict(f.workspace.origin, f.workspace.scopeId, f.workspace.workspaceId).catch(cause => cause)
    if (changed === "workspace") f.activeWorkspace.id = "other-workspace"
    else f.current.value = { ...f.profile, device: { ...f.profile.device, publicKey: "changed-device-key" } }
    release()
    expect(await requested).toMatchObject({ message: expect.stringMatching(/identity changed|workspace switched/i) })
    expect(runtime.recoverConflict).not.toHaveBeenCalled()
  } finally { release?.() }
})

it("Given an idle Rusty connection, when that board is selected and then its content changes, then each intent reads that board once", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
  await controller.syncNow()
  const passes = runtime.workspaceSync.mock.calls.length
  await controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: false })
  expect(runtime.workspaceSync).toHaveBeenCalledTimes(passes + 1)
  await controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
  expect(runtime.workspaceSync).toHaveBeenCalledTimes(passes + 2)
})

afterEach(() => {
  for (const cleanup of runtime.cleanup.splice(0)) cleanup()
  runtime.calls.length = 0
  runtime.identityInitialPushes.length = 0
  runtime.replicaOperations.length = 0
  runtime.identitySync.mockReset().mockResolvedValue(true)
  runtime.identityInitialPush.mockReset().mockResolvedValue(true)
  runtime.workspaceSync.mockReset().mockResolvedValue(true)
  runtime.maintenance.mockReset().mockResolvedValue(undefined)
  runtime.provision.mockReset()
  runtime.migrate.mockReset().mockResolvedValue(undefined)
  runtime.revokeIdentityDevice.mockReset().mockResolvedValue(undefined)
  runtime.recoverConflict.mockReset().mockResolvedValue(undefined)
  runtime.readRustyStatus.mockReset().mockResolvedValue({ capability: undefined })
  runtime.scopeApproval.mockReset().mockImplementation(async (_config, _profile, _revoked, options) => { await options.confirmed?.({}); return 1 })
  runtime.retainHistory.mockReset().mockResolvedValue(undefined)
  runtime.compactHistory.mockReset().mockResolvedValue(undefined)
  runtime.historyPressure = undefined
  runtime.writer.mockReset().mockImplementation(async (_app, config, guard) => { guard(); return config })
  runtime.fetchAttachment.mockReset()
  resetIdentityStorageForTest()
})

async function fixture() {
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("Scheduler owner")
  const personId = profile.identity.personId
  const token = "A".repeat(43)
  const access = { origin: "https://rusty.example", servicePublicKey: token, readToken: token, writeToken: token,
    contentKey: token, keyEpoch: 1, policyRevision: 1, cursor: 0, lastUploaded: "" }
  const identity: IdentityReplicaConfig = { ...access, purpose: "identity", personId, scopeId: `identity-${crypto.randomUUID()}` }
  const workspace: BlindReplicaConfig = { ...access, purpose: "workspace", workspaceId: "workspace-a", scopeId: `board-${crypto.randomUUID()}` }
  const current = shallowRef(profile)
  const version = ref(0)
  const localChanges: Array<() => void> = []
  const activeWorkspace = reactive({ id: workspace.workspaceId })
  const activeDocument = shallowRef<Automerge.Doc<{ id: string; text: string }> | null>(null)
  const app = {
    ready: ref(true), docVersion: version, getCurrentProfile: () => current.value,
    activeWorkspace, getActiveDoc: () => activeDocument.value, getWorkspaceRole: async () => "owner", reconcile: async () => {},
    subscribeLocalChanges: (listener: () => void) => { localChanges.push(listener); return () => {} },
  } as unknown as Parameters<typeof useBlindReplication>[0]
  return { profile, personId, identity, workspace, current, version, localChanges, activeWorkspace,
    activeDocument, start: () => useBlindReplication(app) }
}

it("Given a new Identity with no Rusty storage, when showing local devices, then keep the private catalog absent", async () => {
  const f = await fixture()
  const key = privateReplicaStateStorageKey(f.personId)
  expect(await readLocal(key)).toBeNull()
  const controller = f.start()
  try {
    await vi.dynamicImportSettled()
    await vi.waitFor(() => expect(controller.currentDeviceId.value).toBe(f.profile.device.deviceId))
    expect(await readLocal(key)).toBeNull()
    expect(runtime.workspaceSync).not.toHaveBeenCalled()
  } finally { controller.dispose() }
})

it("Given the selected board is checking Rusty, when the SDK mirror confirms, then its freshness changes from checking to checked", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const pending = Promise.withResolvers<boolean>()
  runtime.workspaceSync.mockReturnValueOnce(pending.promise)
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checking"))
    pending.resolve(true)
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checked"))
  } finally { pending.resolve(false); controller.dispose() }
})

it("Given a confirmed Rusty check, when credentials change, then do not show the old confirmation while the new check is pending", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  const pending = Promise.withResolvers<boolean>()
  try {
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checked"))
    await controller.syncNow()
    runtime.workspaceSync.mockReturnValueOnce(pending.promise)
    await setReplicaPreference(f.personId, { ...f.workspace, policyRevision: 2, readToken: "B".repeat(42) + "A" })
    identityDevicePreferencesChanged(f.personId)
    await vi.waitFor(() => expect(controller.configs.value[0]?.policyRevision).toBe(2))
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checking"))
    pending.resolve(true)
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checked"))
  } finally { pending.resolve(true); controller.dispose() }
})

it("Given a confirmed Rusty check, when its confirmation expires, then show overdue", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("checked"))
    const checked = controller.statuses.value[replicaKey(f.workspace)]!.lastSyncedAt!
    controller.now.value = checked + 45_001
    expect(controller.boardFreshness.value.phase).toBe("overdue")
  } finally { controller.dispose() }
})

it.each(["catching-up", "unavailable"] as const)("Given an SDK mirror is %s, when its check finishes, then expose that freshness state", async phase => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  if (phase === "catching-up") runtime.workspaceSync.mockResolvedValue(false)
  else runtime.workspaceSync.mockRejectedValue(rustyRequestFailure(new Error("Offline")))
  const controller = f.start()
  try { await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe(phase)) }
  finally { controller.dispose() }
})

it("Given SDK history pressure reaches its limit, when Rusty sync completes, then archive once after editing focus leaves", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.historyPressure = { baselineId: null, admittedChanges: 512, encodedBytes: 120, archiveRequired: true }
  let editing = true
  vi.stubGlobal("document", { get activeElement() { return editing ? { tagName: "TEXTAREA" } : null } })
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
    expect(runtime.compactHistory).not.toHaveBeenCalled()
    editing = false
    await controller.syncNow()
    await vi.waitFor(() => expect(runtime.compactHistory).toHaveBeenCalledOnce())
  } finally { controller.dispose(); vi.unstubAllGlobals() }
})

const file: BlobDescriptor = { blobId: `sha256:${"A".repeat(43)}`,
  name: "private.txt", mediaType: "text/plain", size: 2 }

it.each([
  { admittedChanges: 511, encodedBytes: 100, archiveRequired: false },
  { admittedChanges: 512, encodedBytes: 100, archiveRequired: true },
  { admittedChanges: 1, encodedBytes: 4 * 1024 * 1024, archiveRequired: true },
])("Given SDK pressure $admittedChanges changes and $encodedBytes bytes, when sync completes, then archive only at the SDK limit", async pressure => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.historyPressure = { baselineId: null, ...pressure }
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
    if (pressure.archiveRequired) await vi.waitFor(() => expect(runtime.compactHistory).toHaveBeenCalledOnce())
    else { await controller.syncNow(); expect(runtime.compactHistory).not.toHaveBeenCalled() }
  } finally { controller.dispose() }
})

it("Given automatic archive is in progress, when another sync is requested, then wait for archive and sync once", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.historyPressure = { baselineId: null, admittedChanges: 512, encodedBytes: 100, archiveRequired: true }
  const pending = Promise.withResolvers<void>()
  runtime.compactHistory.mockReturnValue(pending.promise)
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(runtime.compactHistory).toHaveBeenCalledOnce())
    const count = runtime.workspaceSync.mock.calls.length
    const retry = controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: false })
    await Promise.resolve()
    expect(runtime.workspaceSync).toHaveBeenCalledTimes(count)
    runtime.historyPressure = { baselineId: "new-basis", admittedChanges: 0, encodedBytes: 0, archiveRequired: false }
    pending.resolve()
    await retry
    expect(runtime.workspaceSync).toHaveBeenCalledTimes(count + 1)
    expect(runtime.compactHistory).toHaveBeenCalledOnce()
  } finally { pending.resolve(); controller.dispose() }
})

it("Given other storage deliveries are running, when archiving a board, then archive without waiting for them", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  for (const workspaceId of ["board-b", "board-c", "board-d"]) {
    await setReplicaPreference(f.personId, { ...f.workspace, workspaceId, scopeId: workspaceId })
  }
  const active = Promise.withResolvers<boolean>()
  const unrelated = Promise.withResolvers<boolean>()
  const queued = Promise.withResolvers<boolean>()
  runtime.workspaceSync.mockImplementation(config => {
    if (config.workspaceId === f.workspace.workspaceId) return active.promise
    if (config.workspaceId === "board-b" || config.workspaceId === "board-c") return unrelated.promise
    if (config.workspaceId === "board-d") return queued.promise
    return Promise.resolve(true)
  })
  const readBoards = () => runtime.workspaceSync.mock.calls.map(([config]) => config.workspaceId)
  const controller = f.start()
  let archive: Promise<void> | undefined
  try {
    await vi.waitFor(() => expect(readBoards()).toEqual(expect.arrayContaining(["workspace-a", "board-b", "board-c"])))
    runtime.compactHistory.mockImplementation(async () => { expect(readBoards()).toContain("board-b") })
    archive = controller.compactWorkspaceHistory(f.workspace.workspaceId)
    await vi.waitFor(() => expect(runtime.compactHistory).toHaveBeenCalledExactlyOnceWith(f.workspace.workspaceId), { timeout: 500 })
    await archive
    active.resolve(true)
    unrelated.resolve(true)
    await vi.waitFor(() => expect(readBoards()).toContain("board-d"))
  } finally {
    active.resolve(true)
    unrelated.resolve(true)
    queued.resolve(true)
    await archive?.catch(() => undefined)
  }
})

it("Given confirmed history completion, when background synchronization starts and finishes, then retain its workspace notice", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
  await controller.syncNow()
  const message = "Older history archived. Previous versions remain available."
  controller.historyNotices.value[f.workspace.workspaceId] = message
  let release!: () => void
  runtime.workspaceSync.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
  const pending = controller.syncNow()
  await vi.waitFor(() => expect(release).toBeTypeOf("function"))
  expect(controller.historyNotices.value).toEqual({ [f.workspace.workspaceId]: message })
  release(); await pending
  expect(controller.historyNotices.value).toEqual({ [f.workspace.workspaceId]: message })
})

it("Given an active workspace file request, then the controller supplies a live session guard to Rusty delivery", async () => {
  const f = await fixture()
  const controller = f.start()
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  runtime.fetchAttachment.mockImplementationOnce(async (_app, workspaceId, descriptor, guard) => {
    guard()
    expect(workspaceId).toBe(f.workspace.workspaceId)
    expect(descriptor).toEqual(file)
    return new Uint8Array([1, 2])
  })
  const peer = vi.fn(async () => undefined)
  expect(await controller.fetchAttachment(f.workspace.workspaceId, file, peer)).toEqual(new Uint8Array([1, 2]))
  expect(peer).not.toHaveBeenCalled()
})

it.each(["workspace", "identity"] as const)(
  "Given a file download waits, when the active %s changes, then never return the previous session's bytes", async changed => {
    const f = await fixture()
    const controller = f.start()
    await vi.waitFor(() => expect(controller.busy.value).toBe(false))
    runtime.fetchAttachment.mockImplementationOnce(async () => {
      if (changed === "workspace") f.activeWorkspace.id = "different-workspace"
      else f.current.value = { ...f.profile, device: { ...f.profile.device, publicKey: "different-device-key" } }
      return new Uint8Array([1, 2])
    })
    await expect(controller.fetchAttachment(f.workspace.workspaceId, file)).rejects.toThrow(/identity|workspace|session/i)
  },
)

it("Given board and personal Rusty connections, when removal receives confirmed revocation, then remove only that board connection", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled())
  await controller.syncNow()
  await controller.remove(f.workspace)
  expect(runtime.retainHistory).toHaveBeenCalledOnce()
  expect(runtime.scopeApproval).toHaveBeenCalledWith(expect.objectContaining({ scopeId: f.workspace.scopeId }), f.profile, true, expect.objectContaining({ scopePurpose: "workspace" }))
  expect(await getReplicaConfigurations(f.personId)).toEqual([])
  expect(controller.identityConfigs.value[0]?.scopeId).toBe(f.identity.scopeId)
})

it("Given Rusty rejects board removal, when restarting after failure, then resume pending revocation and preserve Identity", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled(), { timeout: 5000 })
  await controller.syncNow()
  runtime.scopeApproval.mockRejectedValue(new Error("Rusty unavailable"))
  await expect(controller.remove(f.workspace)).rejects.toThrow("Rusty unavailable")
  const pending = (await getReplicaConfigurations(f.personId))[0]
  expect(pending).toMatchObject({ scopeId: f.workspace.scopeId, removalPending: true })
  expect(replicaStatus(pending, controller.statuses.value[replicaKey(pending)], Date.now())).toBe("Removal pending")
  expect(controller.identityConfigs.value[0]?.scopeId).toBe(f.identity.scopeId)
  controller.dispose()
  runtime.scopeApproval.mockImplementation(async (_config, _profile, _revoked, options) => { await options.confirmed?.({}); return 1 })
  const restored = f.start()
  try {
    await vi.waitFor(() => expect(runtime.scopeApproval).toHaveBeenCalledTimes(2), { timeout: 5000 })
    await vi.waitFor(() => expect(restored.configs.value).toEqual([]))
    expect(await getReplicaConfigurations(f.personId)).toEqual([])
    expect(runtime.retainHistory).toHaveBeenCalledOnce()
    expect(restored.identityConfigs.value[0]?.scopeId).toBe(f.identity.scopeId)
  } finally { restored.dispose() }
})

it("Given personal inventory never resolves, when an installed board is already configured, then that board sync still finishes", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  runtime.identitySync.mockImplementation(() => new Promise<boolean>(() => {}))
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
  await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
})

it.each(["board", "profile"])("Given %s sync paused while another replica is stalled, when the normal poll runs, then retry it independently", async scope => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const [failed, stalled] = scope === "board" ? [f.workspace, f.identity] : [f.identity, f.workspace]
  const [retrySync, stalledSync] = scope === "board" ? [runtime.workspaceSync, runtime.identitySync] : [runtime.identitySync, runtime.workspaceSync]
  const blocked = Promise.withResolvers<boolean>()
  const recovery = Promise.withResolvers<boolean>()
  stalledSync.mockReturnValueOnce(blocked.promise)
  retrySync.mockRejectedValueOnce(new Error("Transient local sync failure")).mockReturnValueOnce(recovery.promise)
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  const controller = f.start()
  try {
    await vi.waitFor(() => {
      expect(controller.statuses.value[replicaKey(failed)]?.phase).toBe("paused")
      expect(controller.statuses.value[replicaKey(stalled)]?.phase).toBe("syncing")
    })
    await vi.advanceTimersByTimeAsync(visibleReplicationPollMs)
    await vi.waitFor(() => expect(retrySync).toHaveBeenCalledTimes(2), { timeout: 500 })
    await vi.advanceTimersByTimeAsync(visibleReplicationPollMs)
    expect(retrySync).toHaveBeenCalledTimes(2)
    recovery.resolve(true)
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(failed)]?.phase).toBe("synced"))
    expect(retrySync.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(controller.deviceSyncIssues.value[replicaKey(failed)]).toBeUndefined()
    expect(controller.statuses.value[replicaKey(stalled)]?.phase).toBe("syncing")
  } finally { blocked.resolve(true); recovery.resolve(true); vi.useRealTimers() }
})

it("Given the full pass is still checking the profile, when the user returns to the tab, then the active board starts a fresh read", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const profile = Promise.withResolvers<boolean>()
  const freshRead = Promise.withResolvers<boolean>()
  runtime.identitySync.mockReturnValueOnce(profile.promise)
  runtime.workspaceSync.mockResolvedValueOnce(true).mockReturnValueOnce(freshRead.promise)
  const windowEvents = new EventTarget()
  vi.stubGlobal("window", windowEvents)
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
    const restored = Object.assign(new Event("pageshow"), { persisted: true })
    windowEvents.dispatchEvent(restored)
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(2), { timeout: 500 })
    expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("syncing")
    expect(controller.boardFreshness.value.phase).toBe("checked")
    freshRead.resolve(true)
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
    expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("syncing")
  } finally { profile.resolve(true); freshRead.resolve(true); vi.unstubAllGlobals() }
})

it("Given the full pass is still checking the profile, when the owner clicks Sync now, then the active board completes a read before the profile returns", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const profile = Promise.withResolvers<boolean>()
  const board = Promise.withResolvers<boolean>()
  runtime.identitySync.mockReturnValueOnce(profile.promise)
  runtime.workspaceSync.mockResolvedValueOnce(true).mockReturnValueOnce(board.promise)
  const controller = f.start()
  let action: Promise<void> | undefined
  try {
    await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalledOnce())
    expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced")
    action = controller.syncNow()
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(2), { timeout: 500 })
    expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("syncing")
    board.resolve(true)
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
    expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("syncing")
  } finally { profile.resolve(true); board.resolve(true); await action }
})

it("Given profile sync is stalled and the board already started a read, when the owner clicks Sync now, then read the board again after that read finishes", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  const profile = Promise.withResolvers<boolean>()
  const board = Promise.withResolvers<boolean>()
  runtime.identitySync.mockReturnValueOnce(profile.promise)
  runtime.workspaceSync.mockResolvedValueOnce(true).mockReturnValueOnce(board.promise)
  const controller = f.start()
  let action: Promise<void> | undefined
  try {
    await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
    void controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: false })
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(2))

    action = controller.syncNow()
    board.resolve(true)

    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(3), { timeout: 500 })
    expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("syncing")
  } finally { board.resolve(true); profile.resolve(true); await action }
})

it("Given one board's mirror is held, when another board is active, then its mirror still syncs", async () => {
  const f = await fixture()
  const other: BlindReplicaConfig = { ...f.workspace, workspaceId: "workspace-held", scopeId: `held-${crypto.randomUUID()}` }
  await setReplicaPreference(f.personId, other)
  await setReplicaPreference(f.personId, f.workspace)
  expect(await getReplicaConfigurations(f.personId)).toHaveLength(2)
  const started: string[] = []
  let release!: () => void
  runtime.workspaceSync.mockImplementation((config: BlindReplicaConfig) => {
    started.push(config.scopeId)
    if (config.scopeId === other.scopeId) return new Promise<boolean>(resolve => { release = () => resolve(true) })
    return Promise.resolve(true)
  })
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(2))
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced"))
    expect(release).toBeTypeOf("function")
  } finally { release?.() }
})

it("Given two background board requests are held, when selecting another board, then it syncs before either request returns", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  for (const workspaceId of ["workspace-b", "workspace-c", "workspace-d"])
    await setReplicaPreference(f.personId, { ...f.workspace, workspaceId, scopeId: `scope-${workspaceId}` })
  const other = (await getReplicaConfigurations(f.personId)).filter(config => config.workspaceId !== f.workspace.workspaceId)
  const target = other[2]!
  const release = Promise.withResolvers<boolean>()
  const started = new Set<string>()
  runtime.workspaceSync.mockImplementation(config => {
    started.add(config.workspaceId)
    return config.workspaceId === f.workspace.workspaceId || config.workspaceId === target.workspaceId
      ? Promise.resolve(true) : release.promise
  })
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(other.slice(0, 2).every(config => started.has(config.workspaceId))).toBe(true))
    void controller.syncWorkspace({ workspaceId: target.workspaceId, changed: false })
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(target)]?.phase).toBe("synced"))
  } finally { release.resolve(true) }
})

it("Given only a personal Rusty connection, when the app starts, then its normal loop synchronizes identity without needing a board config", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalledTimes(1))
  await controller.syncNow()
  expect(runtime.calls.map(call => call.purpose)).toEqual(["identity"])
  expect(controller.configs.value).toEqual([])
  expect(controller.identityConfigs.value[0]?.personId).toBe(f.personId)
  expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("synced")
})

it("Given an existing board Rusty connection lacks private delivery, when the normal loop starts, then provision and start a separate personal replica", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.provision.mockImplementationOnce(async () => { await setReplicaPreference(f.personId, f.identity); return f.identity })
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalled())
  await controller.syncNow()
  expect(runtime.provision).toHaveBeenCalledTimes(1)
  expect(runtime.calls.map(call => call.purpose)).toEqual(expect.arrayContaining(["workspace", "identity", "identity"]))
  expect(runtime.identityInitialPushes[0]).toMatchObject(f.identity)
  expect(runtime.replicaOperations.indexOf("workspace-sync")).toBeLessThan(runtime.replicaOperations.indexOf("identity-sync"))
  expect(runtime.replicaOperations.indexOf("identity-initial-push")).toBeLessThan(runtime.replicaOperations.indexOf("identity-sync"))
})

it("Given private scope migration is unavailable, then expose its actual setup failure while existing board replication continues", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.provision.mockRejectedValue(new Error("Owner policy migration required"))
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled())
  await controller.syncNow()
  expect(controller.profileSetupErrors.value[f.workspace.origin]).toBe("Owner policy migration required")
  expect(controller.profilePermissionUpdates.value).toEqual([])
  expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced")
  expect(runtime.identitySync).not.toHaveBeenCalled()
})

it("Given private identity-scope provisioning requires a Rusty permission update, then mark that origin for explicit owner action", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.provision.mockRejectedValueOnce(new RustyPermissionMigrationRequiredError())
  const controller = f.start()

  await vi.waitFor(() => expect(controller.profilePermissionUpdates.value).toEqual([f.workspace.origin]))
  expect(controller.profileSetupErrors.value[f.workspace.origin]).toMatch(/Update Rusty device access/i)
  expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled()
})

it("Given an identity replica reports missing Rusty permission, then mark its origin for explicit owner action", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  runtime.identitySync.mockRejectedValueOnce(new RustyPermissionMigrationRequiredError())
  const controller = f.start()

  await vi.waitFor(() => expect(controller.profilePermissionUpdates.value).toEqual([f.identity.origin]))
  await vi.waitFor(() => expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("paused"))
  expect(controller.statuses.value[replicaKey(f.identity)]).toMatchObject({
    phase: "paused",
  })
})

it("Given Rusty permission migration is required, when owner updates device access, then retry provisioning and clear the origin flag", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.provision.mockRejectedValueOnce(new RustyPermissionMigrationRequiredError())
  const controller = f.start()
  await vi.waitFor(() => expect(controller.profilePermissionUpdates.value).toEqual([f.workspace.origin]))
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  runtime.migrate.mockResolvedValue(undefined)

  await controller.updateDeviceAccess(f.workspace.origin, f.workspace.workspaceId)

  expect(runtime.migrate).toHaveBeenCalledWith(expect.anything(), f.workspace.origin, f.workspace.workspaceId, expect.any(Function))
  expect(runtime.provision).toHaveBeenCalledTimes(2)
  expect(controller.profilePermissionUpdates.value).toEqual([])
  expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled()
})

it("Given permission migration remains unavailable, when explicit update fails, then preserve origin flag and user-visible error", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  runtime.identitySync.mockRejectedValueOnce(new RustyPermissionMigrationRequiredError())
  const controller = f.start()
  await vi.waitFor(() => expect(controller.profilePermissionUpdates.value).toEqual([f.identity.origin]))
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  runtime.migrate.mockRejectedValue(new Error("Owner approval denied"))

  await expect(controller.updateDeviceAccess(f.identity.origin, f.workspace.workspaceId)).rejects.toThrow("Owner approval denied")

  expect(controller.profilePermissionUpdates.value).toEqual([f.identity.origin])
  expect(controller.error.value).toBe("Owner approval denied")
  expect(runtime.identitySync).toHaveBeenCalledTimes(1)
})

it("Given a personal snapshot adds a board connection, when the normal pass pulls it, then that pass reloads settings and synchronizes the new board", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  runtime.identitySync.mockImplementationOnce(async () => {
    await setReplicaPreference(f.personId, f.workspace)
    identityDevicePreferencesChanged(f.personId)
    return true
  })
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled())
  await controller.syncNow()
  expect(runtime.calls.map(call => call.purpose)).toEqual(expect.arrayContaining(["identity", "workspace"]))
  expect(controller.configs.value[0]?.workspaceId).toBe("workspace-a")
})

it("Given personal replication fails, when a board sync succeeds, then health distinguishes the failure and does not stop board delivery", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  await setReplicaPreference(f.personId, f.workspace)
  runtime.identitySync.mockRejectedValue(new Error("Private scope revoked"))
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled())
  await controller.syncNow()
  expect(runtime.workspaceSync, controller.error.value).toHaveBeenCalled()
  expect(controller.statuses.value[replicaKey(f.identity)]).toMatchObject({ phase: "paused" })
  expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced")
  expect(controller.deviceSyncIssues.value[replicaKey(f.identity)]).toContain("Profile sync failed on this device")
  expect(controller.profilePermissionUpdates.value).toEqual([])
})

it("Given personal credentials change, when private settings notify the app, then the next pass creates a replica for the exact new credential revision", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.calls).toHaveLength(1))
  await controller.syncNow()
  await setReplicaPreference(f.personId, { ...f.identity, keyEpoch: 2, contentKey: "B".repeat(42) + "A",
    historicalContentKeys: { "1": f.identity.contentKey } })
  identityDevicePreferencesChanged(f.personId)
  await vi.waitFor(() => expect(runtime.calls, controller.error.value).toHaveLength(2))
  expect(runtime.calls[1]?.config).toMatchObject({ keyEpoch: 2, contentKey: "B".repeat(42) + "A",
    historicalContentKeys: { "1": f.identity.contentKey } })
})

it("Given another registered identity device, when owner removes its Rusty access, then call the identity-wide transition with a live session guard", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  const controller = f.start()
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  await controller.revokeIdentityDevice(f.identity.origin, "other-registered-device")
  expect(runtime.revokeIdentityDevice).toHaveBeenCalledTimes(1)
  const [app, origin, deviceId, guard] = runtime.revokeIdentityDevice.mock.calls[0]!
  expect(app).toBeDefined()
  expect(origin).toBe(f.identity.origin)
  expect(deviceId).toBe("other-registered-device")
  expect(guard).toBeTypeOf("function")
  expect(() => guard()).not.toThrow()
  f.current.value = { ...f.profile, device: { ...f.profile.device, deviceId: "replacement-device" } }
  expect(() => guard()).toThrow(/identity changed/i)
})

it("Given a paused credential conflict, when the owner resumes recovery, then bind it to the exact workspace session", async () => {
  const f = await fixture()
  const controller = f.start()
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  await controller.recoverCredentialConflict("https://rusty.example", "conflicted-scope", f.workspace.workspaceId)
  expect(runtime.recoverConflict).toHaveBeenCalledTimes(1)
  const [app, origin, scopeId, workspaceId, guard] = runtime.recoverConflict.mock.calls[0]!
  expect(app).toBeDefined()
  expect(origin).toBe("https://rusty.example")
  expect(scopeId).toBe("conflicted-scope")
  expect(workspaceId).toBe(f.workspace.workspaceId)
  expect(guard).toBeTypeOf("function")
  expect(() => guard()).not.toThrow()
  f.activeWorkspace.id = "another-workspace"
  expect(() => guard()).toThrow(/identity changed or workspace switched/i)
})

it("Given refreshed Identity retains the same credentials, when its active profile instance changes during sync, then rebuild the replica and invalidate its old session", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  let release!: () => void
  runtime.identitySync.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.identitySync).toHaveBeenCalled())
  const old = runtime.calls[0]!
  const retained = [...controller.identityConfigs.value]
  const refreshed = { ...f.profile }
  f.current.value = refreshed
  f.version.value += 1
  try {
    expect(() => old.guard()).toThrow("Identity changed")
    await nextTick()
    expect(controller.identityConfigs.value).toEqual(retained)
  }
  finally { release() }
  await vi.waitFor(() => expect(runtime.calls).toHaveLength(2))
  await controller.syncNow()
  expect(runtime.calls[1]!.profile).toBe(refreshed)
  expect(runtime.calls[1]!.config).toEqual(old.config)
  expect(controller.statuses.value[replicaKey(f.identity)]?.phase).toBe("synced")
  expect(controller.deviceSyncIssues.value).toEqual({})
})

it("Given an unchanged active Identity, when a board revision advances, then retain its cached replica session", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.calls).toHaveLength(1))
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  const old = runtime.calls[0]!
  f.version.value += 1
  await controller.syncNow()
  expect(runtime.calls).toHaveLength(1)
  expect(() => old.guard()).not.toThrow()
})

it("Given the same person's active device changes during sync, then the old replica cannot continue under the replacement device", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  let release!: () => void
  runtime.identitySync.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true) }))
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.calls).toHaveLength(1))
  const old = runtime.calls[0]!
  f.current.value = { ...f.profile, device: { ...f.profile.device, deviceId: "replacement-device" } }
  f.version.value += 1
  await vi.waitFor(() => expect(() => old.guard()).toThrow("Identity changed"))
  release()
  await controller.syncNow()
  await vi.waitFor(() => expect(runtime.calls.some(call => call.profile?.device.deviceId === "replacement-device"), controller.error.value).toBe(true))
})

it("Given the app unmounts, then a cached private replica's identity guard rejects later work", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.identity)
  f.start()
  await vi.waitFor(() => expect(runtime.calls).toHaveLength(1))
  runtime.cleanup[0]!()
  expect(() => runtime.calls[0]!.guard()).toThrow("Identity changed")
})

it("Given local settings fail before replica construction, when the device retries sync, then reload retained settings and clear the device issue", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const local = await import("../../localDb")
  const read = vi.spyOn(local, "readLocal").mockRejectedValueOnce(new Error("raw-local-startup-failure"))
  let controller: ReturnType<typeof useBlindReplication>
  try {
    controller = f.start()
    await vi.waitFor(() => expect(controller.deviceSyncIssues.value.session).toContain("Sync failed on this device"))
    expect(controller.statuses.value).toEqual({})
    expect(controller.error.value).not.toContain("raw-local-startup-failure")
  } finally { read.mockRestore() }
  await controller!.syncNow()
  expect(runtime.workspaceSync).toHaveBeenCalled()
  expect(controller!.deviceSyncIssues.value).toEqual({})
})

async function stalledBoardPass(activeId: string, stalledId: string) {
  const calls: string[] = []
  const stalled = Promise.withResolvers<boolean>()
  const activeReads: Array<PromiseWithResolvers<boolean>> = []
  runtime.workspaceSync.mockImplementation(config => {
    calls.push(config.workspaceId)
    if (config.workspaceId === stalledId) return stalled.promise
    const gate = Promise.withResolvers<boolean>()
    activeReads.push(gate)
    return gate.promise
  })
  return { calls, stalled, activeReads, activeCount: () => calls.filter(id => id === activeId).length,
    stalledCount: () => calls.filter(id => id === stalledId).length }
}

it("Given one board is in flight and another board is stalled, when the in-flight board is only selected, then that binding is not read again", async () => {
  const f = await fixture()
  const stalledId = "workspace-stalled"
  await setReplicaPreference(f.personId, f.workspace)
  await setReplicaPreference(f.personId, { ...f.workspace, workspaceId: stalledId, scopeId: `scope-${stalledId}` })
  const pass = await stalledBoardPass(f.workspace.workspaceId, stalledId)
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(pass.activeCount()).toBe(1))
    await vi.waitFor(() => expect(pass.stalledCount()).toBe(1))
    void controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: false })
    pass.activeReads[0]!.resolve(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(pass.activeCount()).toBe(1)
    expect(pass.stalledCount()).toBe(1)
  } finally { pass.stalled.resolve(true); for (const gate of pass.activeReads) gate.resolve(true) }
})

it("Given one board is in flight and another board is stalled, when that board changes during the read and during its follow-up, then both reads happen before the stalled board returns", async () => {
  const f = await fixture()
  const stalledId = "workspace-stalled"
  await setReplicaPreference(f.personId, f.workspace)
  await setReplicaPreference(f.personId, { ...f.workspace, workspaceId: stalledId, scopeId: `scope-${stalledId}` })
  const pass = await stalledBoardPass(f.workspace.workspaceId, stalledId)
  const controller = f.start()
  const activeId = f.workspace.workspaceId
  try {
    await vi.waitFor(() => expect(pass.activeCount()).toBe(1))
    await vi.waitFor(() => expect(pass.stalledCount()).toBe(1))
    void controller.syncWorkspace({ workspaceId: activeId, changed: true })
    pass.activeReads[0]!.resolve(true)
    await vi.waitFor(() => expect(pass.activeCount()).toBe(2))
    expect(pass.stalledCount()).toBe(1)
    void controller.syncWorkspace({ workspaceId: activeId, changed: true })
    pass.activeReads[1]!.resolve(true)
    await vi.waitFor(() => expect(pass.activeCount()).toBe(3))
    expect(pass.stalledCount()).toBe(1)
  } finally { pass.stalled.resolve(true); for (const gate of pass.activeReads) gate.resolve(true) }
})

it("Given a stalled personal inventory, when a board edit races with replica replies, then deliver the edited revision before the inventory returns", async () => {
  const f = await fixture()
  const other = { ...f.workspace, workspaceId: "workspace-other", scopeId: "scope-other" }
  await setReplicaPreference(f.personId, f.workspace)
  await setReplicaPreference(f.personId, other)
  await setReplicaPreference(f.personId, f.identity)
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, otherBoardFails) => {
    const inventory = Promise.withResolvers<boolean>()
    const otherReply = Promise.withResolvers<boolean>()
    const firstReply = Promise.withResolvers<boolean>()
    const started = new Set<string>()
    const ready = Promise.withResolvers<void>()
    function recordStart(id: string) {
      started.add(id)
      if (started.size === 3) ready.resolve()
    }
    const delivered: number[] = []
    let revision = 0
    const activeId = f.workspace.workspaceId
    runtime.identitySync.mockImplementation(async () => {
      recordStart("inventory")
      return inventory.promise
    })
    runtime.workspaceSync.mockImplementation(async config => {
      recordStart(config.workspaceId)
      if (config.workspaceId === other.workspaceId) return otherReply.promise
      const captured = revision
      if (captured === 0) await firstReply.promise
      delivered.push(captured)
      return true
    })

    const controller = f.start()
    let editDelivery: Promise<void> | undefined
    try {
      await ready.promise
      expect(started).toEqual(new Set([activeId, other.workspaceId, "inventory"]))
      const edit = scheduler.schedule(Promise.resolve(), "edit active board").then(() => {
        revision++
        editDelivery = controller.syncWorkspace({ workspaceId: activeId, changed: true })
      })
      const active = scheduler.schedule(Promise.resolve(), "finish initial board request").then(() => firstReply.resolve(true))
      const background = scheduler.schedule(Promise.resolve(), "finish unrelated board request").then(() => {
        if (otherBoardFails) otherReply.reject(new Error("Unrelated board request failed"))
        else otherReply.resolve(true)
      })
      await scheduler.waitIdle()
      await Promise.all([edit, active, background])
      await editDelivery
      expect(delivered).toEqual([0, 1])
      expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("synced")
    } finally {
      firstReply.resolve(true)
      otherReply.resolve(true)
      inventory.resolve(true)
      try {
        await editDelivery
        await vi.waitFor(() => expect(controller.busy.value).toBe(false), { interval: 5 })
      } finally {
        for (const cleanup of runtime.cleanup.splice(0)) cleanup()
      }
    }
  }), { numRuns: 24, seed: 52663 })
})

it("Given other installed boards are idle, when one board's content changes, then Rusty reads that board without polling the others", async () => {
  const f = await fixture()
  const otherId = "workspace-other"
  await setReplicaPreference(f.personId, f.workspace)
  await setReplicaPreference(f.personId, { ...f.workspace, workspaceId: otherId, scopeId: `scope-${otherId}` })
  const controller = f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
  await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  runtime.workspaceSync.mockClear()
  await controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
  expect(runtime.workspaceSync.mock.calls.map(call => call[0]?.workspaceId)).toEqual([f.workspace.workspaceId])
})

it("Given a replica pass is already running, when the local board changes, then another pass starts as soon as the current one finishes", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  const { started, release } = holdNextMirror()
  const controller = f.start()
  try {
    await started
    const passes = runtime.workspaceSync.mock.calls.length
    const edited = controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: true })
    release()
    await edited
    expect(runtime.workspaceSync.mock.calls.length).toBeGreaterThan(passes)
    await vi.waitFor(() => expect(controller.busy.value).toBe(false))
  } finally { release() }
})

it("Given a pass finishes still catching up, when no further edit arrives, then one immediate follow-up runs", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.workspaceSync.mockResolvedValueOnce(false)
  f.start()
  await vi.waitFor(() => expect(runtime.workspaceSync.mock.calls.length).toBeGreaterThan(1))
})

it("Given the document becomes visible, when replica sync is configured, then a pass starts without waiting for the poll", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  let hidden = true
  const listeners = new Set<() => void>()
  vi.stubGlobal("document", { hidden, visibilityState: "hidden",
    addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) } })
  try {
    f.start()
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalled())
    const passes = runtime.workspaceSync.mock.calls.length
    hidden = false
    for (const listener of listeners) listener()
    await vi.waitFor(() => expect(runtime.workspaceSync.mock.calls.length).toBeGreaterThan(passes))
  } finally { vi.unstubAllGlobals() }
})

it("Given a local board without Rusty, when the admitted editor needs an archive, compact once without polling history", async () => {
  const f = await fixture()
  const controller = f.start()
  try {
    const { trackEditorDocument } = await import("../../workspaceEditorDocument")
    const doc = { id: f.workspace.workspaceId, text: "offline" }
    f.activeDocument.value = doc
    f.version.value++
    await nextTick()
    expect(runtime.compactHistory).not.toHaveBeenCalled()
    trackEditorDocument(doc as unknown as Parameters<typeof trackEditorDocument>[0], ["head"], { ordinary: true, compacted: true })
    f.version.value++
    await vi.waitFor(() => expect(runtime.compactHistory).toHaveBeenCalledExactlyOnceWith(doc.id))
    f.version.value++
    await nextTick()
    expect(runtime.workspaceSync).not.toHaveBeenCalled()
    expect(runtime.compactHistory).toHaveBeenCalledOnce()
  } finally { controller.dispose() }
})

it("Given a failed board poll, when retrying, keep the error detail but show checking then applying until admission", async () => {
  const f = await fixture()
  await setReplicaPreference(f.personId, f.workspace)
  runtime.workspaceSync.mockRejectedValueOnce(rustyRequestFailure(new Error("Offline")))
  const pending = Promise.withResolvers<boolean>()
  const controller = f.start()
  try {
    await vi.waitFor(() => expect(controller.boardFreshness.value.phase).toBe("unavailable"), { timeout: 5000 })
    runtime.workspaceSync.mockReturnValueOnce(pending.promise)
    const retry = controller.syncWorkspace({ workspaceId: f.workspace.workspaceId, changed: false })
    await vi.waitFor(() => expect(runtime.workspaceSync).toHaveBeenCalledTimes(2), { timeout: 5000 })
    expect(controller.statuses.value[replicaKey(f.workspace)]?.phase).toBe("error")
    expect(controller.boardFreshness.value.phase).toBe("checking")
    runtime.downloading!()
    expect(controller.boardFreshness.value.phase).toBe("catching-up")
    pending.resolve(true)
    await retry
    expect(controller.boardFreshness.value.phase).toBe("checked")
  } finally { pending.resolve(false); controller.dispose() }
})
