import { assertWorkspaceReplicaPurpose } from "./replicaPurpose"
import type { useTincanban } from "../../state"
import type { BlindReplicaConfig } from "../../product-replica"
import type { readStoredWorkspaceMirrorAttachments } from "../../runtime/workspaceDocumentWorkerClient"
import { privateReplicaConfigurationKey } from "./privateReplicaBinding"
import type { BoardReplicaRead } from "./replicationHealth"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"

type App = Pick<ReturnType<typeof useTincanban>, "getCurrentProfile">
type SyncOptions = { send: boolean; changed?: boolean; onResponse?: () => void; observe?: (value: BoardReplicaRead) => void; reportCoverage?: (status: AttachmentCoverageStatus[]) => void; reportPressure?: (value: { baselineId: string | null; admittedChanges: number; encodedBytes: number; archiveRequired: boolean }) => void }
const activeMirrors = new Map<string, Promise<boolean>>()

export async function syncWorkspace(app: App, config: BlindReplicaConfig, guard: () => void, options: SyncOptions): Promise<boolean> {
  assertWorkspaceReplicaPurpose(config)
  guard()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity unavailable during Rusty replication")
  const key = JSON.stringify([profile.identity.personId, profile.device.deviceId, privateReplicaConfigurationKey(config), options.send])
  let pending = activeMirrors.get(key)
  if (pending && options.changed) {
    try { await pending } catch { /* The new edit still needs its own attempt. */ }
    guard()
    return syncWorkspace(app, config, guard, { ...options, changed: false })
  }
  if (!pending) {
    pending = runWorkspaceMirror(app, config, guard, options)
    activeMirrors.set(key, pending)
    void pending.finally(() => { if (activeMirrors.get(key) === pending) activeMirrors.delete(key) }).catch(() => undefined)
  }
  const result = await pending
  guard()
  return result
}

function loadMirror() {
  return Promise.all([
    import("./workspaceSyncAccess"), import("../../runtime/browserWorkspaceEngine"),
    import("../../runtime/workspaceDocumentWorkerClient"), import("../../storage"),
  ]).catch((cause: unknown) => { mirror = undefined; throw cause })
}
let mirror: ReturnType<typeof loadMirror> | undefined

async function runWorkspaceMirror(app: App, config: BlindReplicaConfig, guard: () => void, options: SyncOptions): Promise<boolean> {
  const [{ workspaceSyncAccess }, { openBrowserWorkspaceEngine }, { readStoredWorkspaceMirrorAttachments }, { defaultStorage }] =
    await (mirror ??= loadMirror())
  const access = await workspaceSyncAccess(app, config, guard)
  const { authority } = access
  const needsFiles = options.send || options.reportCoverage
  const genesisOwner = authority.genesisOwnerPersonId ?? authority.ownerPersonId
  const canPublish = options.send && !config.boardAccess && authority.ownerPersonId === access.profile.identity.personId
  return access.run(async () => {
    await access.ensureCurrent()
    const runtime = await openBrowserWorkspaceEngine({ workspace: config.workspaceId, profile: access.profile,
      genesisOwner, restore: true,
      archiveAuthority: authority.scopeAuthoritySnapshot, mirror: access.mirror,
      rusty: { ...access.rusty, fetch: async (input, init) => {
        const response = await access.rusty.fetch(input, init)
        if (response.ok) options.onResponse?.()
        return response
      } },
      assertActive: guard, connect: async () => { throw new Error("Peer routes are managed by the Iroh host") }, handshake: () => undefined,
      notify: () => { void import("../../statePersistence").then(({ reconcile }) => reconcile(defaultStorage, true, config.workspaceId)).catch(() => undefined) },
    })
    if (!runtime) throw new Error("Workspace checkpoint is unavailable for Rusty replication")
    const attachments = needsFiles ? await readStoredWorkspaceMirrorAttachments(config.workspaceId) : undefined
    let result = await runtime.syncMirror(options.send, attachments?.replicable, () => options.observe?.({ phase: "catching-up" }))
    await access.ensureCurrent()
    if (needsPublication(canPublish, result)) {
      const { publishRetainedHistory } = await import("../../runtime/workspaceHistoryPublication")
      if (await publishRetainedHistory(runtime, authority.ownerPersonId, { config, fetch: access.rusty.fetch, ensureCurrent: access.ensureCurrent }, guard)) {
        result = await runtime.syncMirror(true)
      }
    }
    if (result.complete && options.send && options.reportPressure) options.reportPressure(await runtime.historyPressure())
    await access.ensureCurrent()
    if (attachments && options.reportCoverage) {
      const uploaded = result.confirmedBlobs ?? await runtime.confirmedMirrorBlobs()
      options.reportCoverage(attachmentCoverage(config.workspaceId, attachments, uploaded, result.unavailableBlobs))
    }
    options.observe?.(result.checked ? { phase: "checked", checkedAt: Date.now() } : { phase: "catching-up" })
    return result.complete
  })
}

function needsPublication(owner: boolean, result: { complete: boolean; missingArchive?: string }) {
  return owner && result.complete && result.missingArchive
}

function attachmentCoverage(workspaceId: string, attachments: NonNullable<Awaited<ReturnType<typeof readStoredWorkspaceMirrorAttachments>>>,
  uploaded: ReadonlySet<string>, unavailableBlobs: ReadonlySet<string>) {
  const statuses: AttachmentCoverageStatus[] = attachments.unsupported.map(descriptor => ({
    workspaceId, descriptor, phase: "unsupported", label: "Rusty backup unavailable" }))
  for (const descriptor of attachments.replicable) {
    const complete = uploaded.has(descriptor.blobId)
    const unavailable = !complete && unavailableBlobs.has(descriptor.blobId)
    statuses.push({ workspaceId, descriptor, phase: complete ? "complete" : unavailable ? "unavailable" : "incomplete",
      label: complete ? "Complete on Rusty" : unavailable ? "Rusty unavailable" : "Incomplete on Rusty" })
  }
  return statuses
}
