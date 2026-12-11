import type { useTincanban } from "../state"
import { canonicalizeJson, fromBase64Url, isCurrentIdentityProfile, toBase64Url } from "../domain/identity"
import type { HistoryEntry } from "../domain/history"
import { exportPrivateReplicaState } from "../sync/privateReplicaRepository"
import { authorityValidationFingerprint, readWorkspaceSigningAuthority } from "../sync/changeAuthorization"
import { workspaceSigningContext } from "../sync/workspaceSigning"
import { workspaceHistoryRecoverySources } from "../sync/workspaceHistoryRecoverySources"
import { createReceivedHistoryBaselineRepository } from "../sync/receivedHistoryBaselineRepository"
import { parseWireHistoryBaseline, type WireHistoryBaseline } from "../product-replica"
import { workspacePeerHistoryRecoverySources, type PeerHistoryRemoteRead } from "../sync/workspacePeerHistoryRecoverySources"
import type { PeerHistoryBaselineDescriptor } from "../sync/workspaceSetHistory"
import { capturePeerHistoryBaselineDescriptor } from "../sync/workspaceSetHistory"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import { selectActiveHistoryRoute } from "./workspaceActiveHistoryRoute"
import { archiveScopeFetch, createWorkspaceArchiveDownloader } from "../sync/workspaceHistoryReadAccess"
import { createPeerHistoryBackupReader, type PeerHistoryBackupReader } from "../sync/peerHistoryBackupReader"

import { createArchivedHistoryWorkerClient, type ArchivedHistorySource, type ArchivedVersion } from "../sync/workspaceArchivedHistoryClient"
import { readStoredWorkspaceRole } from "../sync/workspaceDocumentWorkerClient"

type ArchiveWorker = ReturnType<typeof createArchivedHistoryWorkerClient>
type PeerSource = Awaited<ReturnType<typeof workspacePeerHistoryRecoverySources>>[number]
type RustySource = Awaited<ReturnType<typeof workspaceHistoryRecoverySources>>["sources"][number]
type ArchiveSources = Awaited<ReturnType<typeof workspaceHistoryRecoverySources>>
type PeerRouteSource = {
  id: string; workspaceId: string; baselineId: string; signedJson: Uint8Array
  read(objectId: string, binding: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
  row?: PeerSource["row"]; document?: Uint8Array
  rustySource?: RustySource
}
type HistoryRoute = { kind: "rusty"; source: RustySource; envelope: { payload: { baselineId: string; historyEpoch: number; previousBaselineId?: string | null; storage: { authority: unknown } } }; wire: WireHistoryBaseline } |
  { kind: "peer"; source: PeerRouteSource; envelope: { payload: { baselineId: string; historyEpoch: number; previousBaselineId?: string | null } } }

/** Explicit history reads only. Opening/rendering cards never fetches archive content. */
export async function createWorkspaceArchivedHistorySession(app: ReturnType<typeof useTincanban>, workspaceId: string,
  entityId: string, ensureSelected: () => void, remote?: PeerHistoryRemoteRead,
  readRemoteBaseline?: (workspaceId: string, baselineId: string) => Promise<PeerHistoryBaselineDescriptor | undefined>,
  readRemoteDocument?: (workspaceId: string, descriptor: PeerHistoryBaselineDescriptor) => Promise<Uint8Array | undefined>) {
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Identity is unavailable")
  let disposed = false
  const ensureCurrent = () => {
    ensureSelected()
    if (disposed || !isCurrentIdentityProfile(profile) || app.activeWorkspace.id !== workspaceId) throw new Error("Workspace or history selection changed")
  }
  ensureCurrent()
  const workspace = await app.readWorkspaceSummary(workspaceId)
  const signing = await workspaceSigningContext(workspace, profile, "history-recovery-read", "workspaceId", undefined, {
    readAuthority: () => readWorkspaceSigningAuthority(workspaceId), authorityFingerprint: authorityValidationFingerprint,
    workspaceRole: async (_workspace, signer, stored) => {
      const role = await readStoredWorkspaceRole(workspaceId, signer, stored && authorityValidationFingerprint(stored.authority))
      if (role === null) throw new Error("Workspace is unavailable for archived history")
      return role
    },
  })
  const guard = async () => {
    ensureCurrent()
    await signing.requireCurrent()
    ensureCurrent()
  }
  // Recheck the full workspace role at each operation boundary. Individual
  // object reads within that operation need the admitted authority revision.
  const authorityRevision = await signing.requireCurrent()
  const guardSource = async () => {
    ensureCurrent()
    const stored = await readWorkspaceSigningAuthority(workspaceId)
    if (stored.invalid || authorityValidationFingerprint(stored.authority) !== authorityRevision) {
      throw new Error("Workspace signing authority changed")
    }
    ensureCurrent()
  }
  const repository = createReceivedHistoryBaselineRepository(workspaceId, ensureCurrent)
  const activeRead = repository.readActive()
  const backup = createPeerHistoryBackupReader({ workspaceId, personId: profile.identity.personId,
    activeId: activeRead.then(row => row?.baselineId), ensureCurrent, guard: guardSource,
    download: createWorkspaceArchiveDownloader(app, profile, workspaceId, ensureCurrent, guardSource),
  })
  const readObject: PeerHistoryRemoteRead = async (target, baselineId, objectId, binding) => {
    if (target !== workspaceId) throw new Error("Archived history belongs to another workspace")
    try {
      const bytes = await backup.readObject(baselineId, objectId, binding)
      if (bytes) return bytes
    } catch (error) { if (!remote) throw error }
    await guardSource()
    return remote?.(target, baselineId, objectId, binding)
  }
  const [stored, current, peerSources, active] = await Promise.all([
    repository.readArchiveRecords(),
    readWorkspaceSigningAuthority(workspaceId),
    workspacePeerHistoryRecoverySources(profile.identity.personId, workspaceId, guardSource, readObject),
    activeRead,
  ])
  const archive: ArchiveSources = stored.length && stored.every(row => row.scopeId === undefined)
    ? { sources: [], download: async () => undefined }
    : await loadStorageHistory(app, workspaceId, profile, guardSource, ensureCurrent)
  await guard()
  if (current.invalid) throw new Error("Workspace permissions could not be verified")
  const admittedScope = current.authority?.scopeAuthoritySnapshot
  if (!admittedScope && (archive.sources.length || peerSources.length)) throw new Error("History requires this board's saved signed access record")
  // Historical checkpoints may precede current control changes. Current reading rights were checked above;
  // Native separately verifies their original controller against this immutable signed genesis.
  const trustedScopeAuthority = admittedScope ? { genesis: admittedScope.genesis, grants: [], grantIssuers: [],
    revocations: [], controlTransfers: [], successionTransfers: [] } : undefined
  const routes = archive.sources.flatMap(source => {
    const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as {
      payload: { baselineId: string; historyEpoch: number; previousBaselineId?: string | null; storage: { authority: unknown } }
    }
    const metadata = source.authorityEvidence as { evidence?: { wire?: unknown } }
    const row = stored.find(value => toBase64Url(value.signedJson) === toBase64Url(source.signedJson))
    const descriptor = metadata?.evidence?.wire ?? row?.wire
    if (!descriptor) return []
    const wire = parseWireHistoryBaseline(descriptor)
    if (wire.signedJson !== toBase64Url(source.signedJson)) throw new Error("Archived history descriptor differs from its signature")
    return [{ kind: "rusty" as const, source, envelope, wire }]
  })
  const peerRoutes = peerSources.map(source => ({ kind: "peer" as const, source: { ...source, id: `peer:${source.baselineId}`,
    rustySource: archive.sources.find(candidate => sameBytes(candidate.signedJson, source.signedJson)) },
    envelope: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as {
      payload: { baselineId: string; historyEpoch: number; previousBaselineId?: string | null }
    } }))
  const availableRoutes: HistoryRoute[] = [...routes, ...peerRoutes]
  const first = selectActiveHistoryRoute(availableRoutes.map(route => ({ baselineId: route.envelope.payload.baselineId,
    signedJson: route.source.signedJson, route })), active)
  const sources: HistoryRoute[] = first ? [first] : []
  const access = createHistoryRouteAccess({ workspaceId, sources, availableRoutes, archive, trustedScopeAuthority, ensureCurrent, guard: guardSource,
    remote, readRemoteBaseline, readRemoteDocument, backup })
  return createHistorySessionApi({ entityId, sources, guard, ...access, onDispose: () => {
    disposed = true
    access.worker.dispose()
    for (const source of archive.sources) source.scope.key.fill(0)
  } })
}

async function loadStorageHistory(app: ReturnType<typeof useTincanban>, workspaceId: string,
  profile: NonNullable<ReturnType<ReturnType<typeof useTincanban>["getCurrentProfile"]>>,
  guard: () => Promise<void>, ensureCurrent: () => void): Promise<ArchiveSources> {
  const personId = profile.identity.personId
  const wire = await exportPrivateReplicaState(personId)
  const wireFingerprint = canonicalizeJson(wire)
  const storageGuard = async () => {
    await guard()
    if (canonicalizeJson(await exportPrivateReplicaState(personId)) !== wireFingerprint) throw new Error("Storage access changed; reopen history")
    ensureCurrent()
  }
  return workspaceHistoryRecoverySources(workspaceId, wire, storageGuard,
    config => archiveScopeFetch(app, profile, config, ensureCurrent))
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

type HistoryRouteAccess = {
  workspaceId: string; sources: HistoryRoute[]; availableRoutes: HistoryRoute[]; archive: ArchiveSources
  trustedScopeAuthority: unknown; ensureCurrent: () => void; guard: () => Promise<void>
  remote?: PeerHistoryRemoteRead
  readRemoteBaseline?: (workspaceId: string, baselineId: string) => Promise<PeerHistoryBaselineDescriptor | undefined>
  readRemoteDocument?: (workspaceId: string, descriptor: PeerHistoryBaselineDescriptor) => Promise<Uint8Array | undefined>
  backup: PeerHistoryBackupReader
}

function createHistoryRouteAccess(input: HistoryRouteAccess) {
  const { sources, availableRoutes, archive, trustedScopeAuthority, ensureCurrent, guard } = input
  const routes = new Map(sources.map(route => [route.source.id, route]))
  const routeFor = (id: string) => {
    const route = routes.get(id)
    if (!route) throw new Error("Archived history source is unavailable")
    return route
  }
  const worker = createArchivedHistoryWorkerClient(trustedScopeAuthority, {
    ensureCurrent,
    guard,
    source: id => workerSource(routeFor(id)),
    download: async (id, objectId) => {
      const route = routeFor(id)
      const source = route.kind === "rusty" ? route.source : route.source.rustySource
      const object = source && await archive.download(source, objectId)
      if (!object) throw new Error("Part of this history is unavailable. Reconnect Rusty or import a complete private backup.")
      return object
    },
    read: (id, objectId, binding) => {
      const route = routeFor(id)
      if (route.kind !== "peer") throw new Error("Archived history is not available from a peer")
      return route.source.read(objectId, binding)
    },
  })
  return {
    worker,
    async advance(child: HistoryRoute, id: string) {
      if (sources.some(route => route.envelope.payload.baselineId === id)) return
      const parent = availableRoutes.find(route => route.envelope.payload.baselineId === id) ?? await readRetainedParentRoute(id, input)
      if (parent.envelope.payload.baselineId !== id || routes.has(parent.source.id)) {
        throw new Error("Selected history source differs from Native parent")
      }
      routes.set(parent.source.id, parent)
      try {
        await worker.verifyParent(child.source.id, parent.source.id, id, child.envelope.payload.historyEpoch)
        await guard()
        sources.push(parent)
      } catch (error) {
        routes.delete(parent.source.id)
        throw error
      }
    },
  }
}

function workerSource(route: HistoryRoute): ArchivedHistorySource {
  if (route.kind === "rusty") return { kind: "rusty", wire: route.wire, scope: route.source.scope,
    pinnedStorage: route.envelope.payload.storage.authority as Extract<ArchivedHistorySource, { kind: "rusty" }>["pinnedStorage"] }
  const { row, document, signedJson, rustySource } = route.source
  const scope = rustySource?.scope
  if (row) return { kind: "stored-peer", row, scope }
  if (!document) throw new Error("Retained peer history source is incomplete")
  return { kind: "retained-peer", signedJson, document, scope }
}

async function readRetainedParentRoute(id: string, input: HistoryRouteAccess): Promise<HistoryRoute> {
  try {
    const source = await input.backup.readBaseline(id)
    if (source) return peerHistoryRoute({ ...source, id: `rusty:${id}` })
  } catch (error) { if (!input.readRemoteBaseline || !input.readRemoteDocument || !input.remote) throw error }
  return readRemoteParentRoute(id, input)
}

async function readRemoteParentRoute(id: string, input: {
  workspaceId: string; guard: () => Promise<void>; remote?: PeerHistoryRemoteRead
  readRemoteBaseline?: (workspaceId: string, baselineId: string) => Promise<PeerHistoryBaselineDescriptor | undefined>
  readRemoteDocument?: (workspaceId: string, descriptor: PeerHistoryBaselineDescriptor) => Promise<Uint8Array | undefined>
}): Promise<HistoryRoute> {
  if (!input.readRemoteBaseline || !input.readRemoteDocument || !input.remote) {
    throw new Error("Earlier history is stored on another authorized device; reconnect it to continue")
  }
  await input.guard()
  const descriptor = capturePeerHistoryBaselineDescriptor(await input.readRemoteBaseline(input.workspaceId, id))
  await input.guard()
  if (descriptor.baselineId !== id) throw new Error("Peer returned a different retained history baseline")
  const document = await input.readRemoteDocument(input.workspaceId, descriptor)
  await input.guard()
  if (!(document instanceof Uint8Array) || document.length !== descriptor.documentLength) throw new Error("Retained peer history document is unavailable")
  const signedJson = fromBase64Url(descriptor.signedJson)
  const remote = input.remote
  return peerHistoryRoute({ id: `peer:${id}`, workspaceId: input.workspaceId, baselineId: id, signedJson, document,
    read: (objectId, binding) => remote(input.workspaceId, id, objectId, binding) })
}

function peerHistoryRoute(source: PeerRouteSource): HistoryRoute {
  const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.signedJson)) as {
    payload: { baselineId: string; historyEpoch: number; previousBaselineId?: string | null }
  }
  return { kind: "peer", source, envelope }
}

function createHistorySessionApi(input: { entityId: string; sources: HistoryRoute[];
  guard: () => Promise<void>; worker: ArchiveWorker;
  advance: (route: HistoryRoute, baselineId: string) => Promise<void>; onDispose: () => void }) {
  const { entityId, sources, guard, worker, advance } = input
  let sourceIndex = 0, after: string | undefined
  const entries = new Map<string, HistoryEntry>()
  return {
    async loadNext(): Promise<{ entries: HistoryEntry[]; hasMore: boolean }> {
      await guard()
      const result: HistoryEntry[] = []
      while (sourceIndex < sources.length && result.length === 0) {
        const route = sources[sourceIndex]!
        const { page, previousBaselineId } = await worker.list(route.source.id, entityId, after)
        if (previousBaselineId) await advance(route, previousBaselineId)
        await guard()
        for (const entry of page.entries) {
          if (entries.has(entry.hash)) continue
          const item: HistoryEntry = { hash: entry.hash, time: entry.time, actor: entry.actor, action: entry.action,
            entityIds: entry.entityIds, message: entry.message, authorLabel: entry.isLegacy ? "Imported" : "Archived author claim",
            isLegacy: entry.isLegacy,
            archive: { sourceId: route.source.id, baselineId: entry.baselineId, historyEpoch: entry.historyEpoch,
              observation: entry.observation.type } }
          entries.set(item.hash, item); result.push(item)
        }
        after = page.nextAfter ?? undefined
        if (!after) sourceIndex++
      }
      return { entries: result, hasMore: sourceIndex < sources.length }
    },
    async readVersion(hash: string): Promise<ArchivedVersion> {
      await guard()
      const entry = entries.get(hash)
      if (!entry?.archive) throw new Error("Load this archived version before restoring it")
      const version = await worker.readVersion(entry.archive.sourceId, entityId, hash)
      await guard()
      if (version.changeHash !== hash || version.baselineId !== entry.archive.baselineId || version.item.id !== entityId ||
          version.historyEpoch !== entry.archive.historyEpoch || version.observation !== entry.archive.observation) {
        throw new Error("Archived version differs from the selected original evidence")
      }
      return version
    },
    dispose: input.onDispose,
  }
}
