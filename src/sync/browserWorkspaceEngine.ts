import { BrowserWorkspaceRuntime, type BrowserWorkspaceOptions, type WorkspaceCheckpointProjection, type WorkspaceCheckpointStore } from "@meta-uber/mesh-workspace"
import type { WorkspaceDocumentV2 } from "../domain/model"
import type { LocalProfile } from "../domain/identity"
import { canonicalizeJson } from "../domain/identityCrypto"
import { readStoredAttachmentRange, writeStoredAttachmentStream } from "../attachments"
import { checkStorageFailureHook } from "../storage"
import { withWorkspaceMutation } from "../workspaceMutation"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredWorkspaceRevision,
  type StoredWorkspaceSnapshot, type WorkspaceEngineCheckpoint } from "../storageJournal"
import { refreshWorkspaceEngineAuthority } from "./workspaceEngineJournal"
import type { WorkspaceEngineConfiguration } from "./workspaceEngineCheckpoint"
import { localWorkspaceAdmissionAuthority } from "./changeAuthorization"
import { workspaceEngineHistoryRows } from "./workspaceEngineHistory"
import { reclassifyStoredWorkspaceInWorker } from "./workspaceDocumentWorkerClient"
import { evaluateWorkspaceInWorker } from "./workspaceEngineWorkerClient"
import { ReplicaProgressConflictError } from "./replicationErrors"
import type { BlindObject } from "@meta-uber/mesh-replication/rusty-replica"

const maxCheckpointCasRetries = 6

type RuntimeInput = Pick<BrowserWorkspaceOptions<WorkspaceDocumentV2>, "workspace" | "connect" | "handshake" | "rusty" | "peerBlobs" | "onError"> & {
  profile: LocalProfile
  genesisOwner: string
  assertActive(): void
  notify(): void
  mirror?: WorkspaceEngineConfiguration["mirror"]
  archiveAuthority?: unknown
  accessEpoch?: number
  restore?: boolean
}

class LegacyWorkspaceSnapshot extends Error {
  constructor() { super("Workspace recovery requires a fresh local replica") }
}

/** Network effects and local edits share the workspace revision in the browser journal. */
export async function openBrowserWorkspaceEngine(input: RuntimeInput) {
  const { workspace, assertActive, notify, connect, handshake, rusty, peerBlobs, onError } = input
  const database = await openWorkspaceJournal()
  const prepare = () => prepareCheckpoint(database, input)
  const first = await withWorkspaceMutation(workspace, prepare).catch(async (error: unknown) => {
    if (!(error instanceof LegacyWorkspaceSnapshot)) throw error
    await reclassifyStoredWorkspaceInWorker({ workspaceId: workspace, profile: input.profile,
      diagnostics: false, initializeEngine: true }, assertActive)
    return withWorkspaceMutation(workspace, prepare)
  })
  if (!first?.workspaceEngine) return
  assertActive()
  const { configuration } = first.workspaceEngine
  let consecutiveCasConflicts = 0
  const storage: WorkspaceCheckpointStore = {
    async read() {
      assertActive()
      const current = await withWorkspaceMutation(workspace, prepare)
      assertActive()
      if (!current?.workspaceEngine) {
        throw new Error("Workspace engine configuration changed")
      }
      return { revision: current.revision, bytes: current.workspaceEngine.bytes, configuration: current.workspaceEngine.configuration }
    },
    compareAndSet(revision, bytes, projection) {
      return withWorkspaceMutation(workspace, async () => {
        assertActive()
        const matched = (await prepare())?.revision === revision &&
          await saveCheckpoint(database, workspace, revision, bytes, projection, assertActive)
        if (matched) {
          consecutiveCasConflicts = 0
          return true
        }
        if (++consecutiveCasConflicts >= maxCheckpointCasRetries) {
          consecutiveCasConflicts = 0
          throw new ReplicaProgressConflictError()
        }
        return false
      })
    },
  }
  assertActive()
  return new BrowserWorkspaceRuntime<WorkspaceDocumentV2>({
    workspace, config: JSON.parse(configuration), initialSnapshot: null,
    policy: { evaluateWorkspace: evaluateWorkspaceInWorker }, storage,
    blobs: {
      readRange: readStoredAttachmentRange,
      putStream: (descriptor, source) => writeStoredAttachmentStream(descriptor, source, assertActive),
    },
    connect, handshake, rusty, peerBlobs, onError, onProjection: notify, pollPeersOnly: true, projectEditor: true,
  })
}

async function saveCheckpoint(database: IDBDatabase, workspace: string, revision: string | number,
  bytes: string, projection: WorkspaceCheckpointProjection | undefined, assertActive: () => void): Promise<boolean> {
  const history = projection?.historyLineage ? workspaceEngineHistoryRows(workspace, projection.historyLineage) : []
  const stores = projection ? ["revisions", "snapshots", "frontiers"] : ["revisions"]
  if (history.length) stores.push("receivedBaselines", "historyProgress")
  const transaction = database.transaction(stores, "readwrite", { durability: "strict" })
  const done = transactionDone(transaction)
  const revisions = transaction.objectStore("revisions")
  try {
    const row = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    assertActive()
    const current = row?.workspaceEngine
    const matched = !!row && !!current && row.revision === revision
    if (matched && current.bytes !== bytes) {
      checkStorageFailureHook()
      const next = { ...row, revision: crypto.randomUUID(), workspaceEngine: { ...current, bytes } }
      if (projection) await saveProjection(transaction, next, projection, history, assertActive)
      // The SDK projects document invalidations for these network transitions. Local edits commit separately.
      else if (row.editorRevision === row.revision) next.editorRevision = next.revision
      revisions.put(next)
    }
    await done
    return matched
  } catch (error) {
    try { transaction.abort() } catch { /* Already aborted. */ }
    await done.catch(() => undefined)
    throw error
  }
}

async function saveProjection(transaction: IDBTransaction, row: StoredWorkspaceRevision,
  projection: WorkspaceCheckpointProjection, history: ReturnType<typeof workspaceEngineHistoryRows>, assertActive: () => void) {
  const state = projection.state as Partial<WorkspaceDocumentV2> | null
  const workspace = row.workspaceId
  if (state?.id !== workspace || typeof state.title !== "string" || typeof state.ownerPersonId !== "string") return
  const snapshots = transaction.objectStore("snapshots")
  const previous = await requestResult(snapshots.get(workspace)) as StoredWorkspaceSnapshot | undefined
  assertActive()
  const head = history.at(-1)
  if (head) await saveProjectionHistory(transaction, workspace, history, head, previous, assertActive)
  const heads = [...projection.heads].sort()
  if (row.editorRevision && sameEditorProjection(previous, heads, state.ownerPersonId, head?.baselineId)) {
    // Transport progress can change without changing the editable projection.
    row.editorRevision = row.revision
    return
  }
  const snapshot: StoredWorkspaceSnapshot = {
    id: workspace, workspaceId: workspace, bytes: projection.bytes, heads,
    title: state.title, archivedAt: state.archivedAt ?? null, ownerPersonId: state.ownerPersonId,
    savedAt: new Date().toISOString(),
    receivedHistory: head?.baselineId ? { baselineId: head.baselineId, excludedLocalChangeHashes: [] }
      : previous?.receivedHistory,
  }
  snapshots.put(snapshot)
  transaction.objectStore("frontiers").delete(workspace)
  row.projectionOwner = state.ownerPersonId
  row.startupAdmission = undefined
  row.editorRevision = row.revision
}

function sameEditorProjection(previous: StoredWorkspaceSnapshot | undefined, heads: string[], owner: string, baseline?: string) {
  return previous && previous.heads.join() === heads.join() && previous.ownerPersonId === owner &&
    (baseline === undefined || baseline === previous.receivedHistory?.baselineId)
}

async function saveProjectionHistory(transaction: IDBTransaction, workspace: string, history: ReturnType<typeof workspaceEngineHistoryRows>,
  head: ReturnType<typeof workspaceEngineHistoryRows>[number], previous: StoredWorkspaceSnapshot | undefined, assertActive: () => void) {
  const baselines = transaction.objectStore("receivedBaselines")
  for (const archive of history) {
    if (!await requestResult(baselines.getKey(archive.id))) baselines.add(archive)
  }
  assertActive()
  if (head.baselineId !== previous?.receivedHistory?.baselineId) {
    transaction.objectStore("historyProgress").put({ id: workspace, workspaceId: workspace,
      baselineId: head.baselineId, admittedChanges: 0, encodedBytes: 0 })
  }
}

export async function detachBrowserWorkspaceMirror(workspace: string, scope: string, assertActive: () => void): Promise<void> {
  const database = await openWorkspaceJournal()
  for (let attempt = 0; attempt < maxCheckpointCasRetries; attempt++) {
    assertActive()
    const saved = await readRevision(database, workspace)
    if (!saved?.workspaceEngine) return
    const previous = JSON.parse(saved.workspaceEngine.configuration) as WorkspaceEngineConfiguration
    if (previous.mirror?.scopeId !== scope) return
    delete previous.mirror
    const configuration = JSON.stringify(previous)
    const result = JSON.parse(await evaluateWorkspaceInWorker(configuration, "null", saved.workspaceEngine.bytes,
      '{"type":"dispatch","event":{"type":"mirrorDetached"}}', Date.now())) as { checkpoint: string; rejection?: string | null }
    if (result.rejection) throw new Error(result.rejection)
    const tx = database.transaction("revisions", "readwrite", { durability: "strict" })
    const done = transactionDone(tx)
    try {
      const store = tx.objectStore("revisions")
      const current = await requestResult(store.get(workspace)) as StoredWorkspaceRevision | undefined
      assertActive()
      if (current?.revision === saved.revision) {
        const revision = crypto.randomUUID()
        store.put({ ...saved, revision, editorRevision: saved.editorRevision === saved.revision ? revision : saved.editorRevision,
          workspaceEngine: { ...saved.workspaceEngine, configuration, bytes: result.checkpoint } })
        await done
        return
      }
      await done
    } catch (error) {
      try { tx.abort() } catch { /* Already aborted. */ }
      await done.catch(() => undefined)
      throw error
    }
  }
  throw new ReplicaProgressConflictError()
}

async function prepareCheckpoint(database: IDBDatabase, input: RuntimeInput, attempt = 0): Promise<StoredWorkspaceRevision | undefined> {
  if (attempt >= maxCheckpointCasRetries) throw new ReplicaProgressConflictError()
  const { workspace, profile, genesisOwner, assertActive } = input
  const first = await readRevision(database, workspace)
  const checkpoint = first?.workspaceEngine
  if (!first || !checkpoint) return input.restore ? openEmptyCheckpoint(database, input, first?.revision, attempt) : first
  const refreshed = await refreshWorkspaceEngineAuthority({ id: workspace, ownerPersonId: genesisOwner }, profile, checkpoint, input.accessEpoch)
  assertActive()
  const nextCheckpoint = await prepareMirrorCheckpoint(refreshed?.checkpoint ?? checkpoint, input)
  if (nextCheckpoint === checkpoint) return first
  const committed = await commitPreparedCheckpoint(database, workspace, first.revision, nextCheckpoint, Boolean(refreshed), assertActive)
  if (!committed) return prepareCheckpoint(database, input, attempt + 1)
  input.notify()
  return committed
}

async function commitPreparedCheckpoint(database: IDBDatabase, workspace: string, expectedRevision: string,
  nextCheckpoint: WorkspaceEngineCheckpoint, refreshed: boolean, assertActive: () => void): Promise<StoredWorkspaceRevision | undefined> {
  const tx = database.transaction("revisions", "readwrite", { durability: "strict" })
  const done = transactionDone(tx)
  try {
    const store = tx.objectStore("revisions")
    const current = await requestResult(store.get(workspace)) as StoredWorkspaceRevision | undefined
    assertActive()
    if (current?.revision !== expectedRevision) {
      await done
      return undefined
    }
    const next = { ...current, revision: crypto.randomUUID(), workspaceEngine: nextCheckpoint }
    // Mirror routing only changes transport state. Authority refresh can reclassify the document.
    if (!refreshed && current.editorRevision === current.revision) next.editorRevision = next.revision
    store.put(next)
    await done
    return next
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted. */ }
    await done.catch(() => undefined)
    throw error
  }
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
  const result = JSON.parse(await evaluateWorkspaceInWorker(configuration, "null", checkpoint.bytes,
    JSON.stringify({ type: "dispatch", event }), Date.now())) as { checkpoint: string; rejection?: string | null }
  if (result.rejection) throw new Error(result.rejection)
  return { ...checkpoint, configuration, bytes: result.checkpoint }
}

function assertMirrorBinding(previous: NonNullable<RuntimeInput["mirror"]>, mirror: NonNullable<RuntimeInput["mirror"]>) {
  if (previous.scopeId !== mirror.scopeId || previous.keyEpoch > mirror.keyEpoch ||
      previous.keyEpoch === mirror.keyEpoch && canonicalizeJson(previous.key) !== canonicalizeJson(mirror.key)) {
    throw new Error("Workspace has a different Rusty scope or key")
  }
}

async function openEmptyCheckpoint(database: IDBDatabase, input: RuntimeInput,
  expectedRevision: string | undefined, attempt = 0): Promise<StoredWorkspaceRevision | undefined> {
  const { workspace, profile, genesisOwner, assertActive, mirror, archiveAuthority } = input
  const { authority, archiveAuthority: localArchiveAuthority, fingerprint } =
    await localWorkspaceAdmissionAuthority({ id: workspace, ownerPersonId: genesisOwner }, profile)
  const { currentOwner, currentEpoch, ...controls } = authority
  const configuration = JSON.stringify({ localPerson: profile.identity.personId, localDevice: profile.device.deviceId,
    localAccessEpoch: input.accessEpoch ?? currentEpoch, mirror, archiveAuthority: archiveAuthority ?? localArchiveAuthority })
  const empty = { ...controls, workspaceId: workspace, expectedCurrentOwner: currentOwner, document: [] }
  const result = JSON.parse(await evaluateWorkspaceInWorker(configuration, JSON.stringify({ empty }), undefined,
    '{"type":"inspect"}', Date.now())) as { checkpoint: string; rejection?: string | null }
  if (result.rejection) throw new Error(result.rejection)
  assertActive()
  checkStorageFailureHook()
  const tx = database.transaction(["revisions", "snapshots"], "readwrite", { durability: "strict" })
  const done = transactionDone(tx)
  try {
    const revisions = tx.objectStore("revisions")
    const current = await requestResult(revisions.get(workspace)) as StoredWorkspaceRevision | undefined
    assertActive()
    if (current?.workspaceEngine || current?.revision !== expectedRevision) {
      await done
      return prepareCheckpoint(database, input, attempt + 1)
    }
    if (await requestResult(tx.objectStore("snapshots").getKey(workspace))) {
      throw new LegacyWorkspaceSnapshot()
    }
    assertActive()
    const row: StoredWorkspaceRevision = { ...current, id: workspace, workspaceId: workspace, revision: crypto.randomUUID(),
      workspaceEngine: { authorityFingerprint: fingerprint, configuration, bytes: result.checkpoint } }
    revisions.put(row)
    await done
    return row
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted. */ }
    await done.catch(() => undefined)
    throw error
  }
}

async function readRevision(database: IDBDatabase, workspace: string) {
  const transaction = database.transaction("revisions")
  const done = transactionDone(transaction)
  const row = await requestResult(transaction.objectStore("revisions").get(workspace)) as StoredWorkspaceRevision | undefined
  await done
  return row
}

/** Ask the SDK to seal a full snapshot on a disposable copy of the current journal. */
export async function captureWorkspaceMirrorSnapshot(workspace: string, scope: string): Promise<BlindObject | undefined> {
  const row = await readRevision(await openWorkspaceJournal(), workspace)
  const checkpoint = row?.workspaceEngine
  if (!checkpoint) return
  const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  if (config.mirror?.scopeId !== scope) return
  const step = async (configuration: string, bytes: string, action: unknown) => {
    const result = JSON.parse(await evaluateWorkspaceInWorker(configuration, "null", bytes, JSON.stringify(action), Date.now())) as {
      checkpoint: string; rejection?: string; archiveSourceReady?: boolean
      historyBaselineId?: string; mirror?: { archiveRoute?: string }
      effects: Array<{ type: string; object?: BlindObject }>
    }
    if (result.rejection) throw new Error(result.rejection)
    return result
  }
  const current = await step(checkpoint.configuration, checkpoint.bytes, { type: "inspectArchiveSource" })
  if (!current.archiveSourceReady) return
  const detached = await step(JSON.stringify({ ...config, mirror: undefined }), checkpoint.bytes,
    { type: "dispatch", event: { type: "mirrorDetached" } })
  const route = current.mirror?.archiveRoute
  const event = route && current.historyBaselineId ? { type: "mirrorSnapshot", baseline: current.historyBaselineId, route }
    : { type: "mirrorSnapshot" }
  const sealed = await step(checkpoint.configuration, detached.checkpoint,
    { type: "dispatch", event })
  const delivery = await step(checkpoint.configuration, sealed.checkpoint,
    { type: "dispatch", event: { type: "tickMirror", send: true } })
  return delivery.effects.find(effect => effect.type === "putObject")?.object
}
