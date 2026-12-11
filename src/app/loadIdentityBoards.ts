import { isEmptyDefaultBoard } from "./identityLocalBoards"
import { connectAdoptedIdentityBoards } from "./connectAdoptedIdentityBoards"
import type { useTincanban } from "../state"
import { isCurrentIdentityProfile } from "../domain/identity"
import { defaultStorage } from "../storage"
import { refreshAvailableWorkspaces } from "../statePersistence"
import { createIdentityReplica } from "../sync/identityReplicaStore"
import { createWorkspaceMirrorReplica } from "../sync/workspaceMirrorReplica"
import type { BlindReplicaConfig } from "../product-replica/config"
import { getIdentityReplicaConfigurations, getReplicaConfigurations } from "../sync/privateReplicaRepository"
import { recordIdentityBrowserSignIn } from "./identityBrowserSignIn"
import { parseBoardRouteUrl, resolveEligibleBoardRoute, type EligibleBoardRoute } from "./boardRoute"
import { peerStore } from "../sync/peerStore"
import type { IdentityPeerRecoveryOptions } from "../sync/identityPeerRecovery"

type App = ReturnType<typeof useTincanban>
export type IdentityWorkspaceRecovery = (workspaceIds: string[], options?: IdentityPeerRecoveryOptions) => Promise<void>

export class IdentityBoardLoadPending extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "IdentityBoardLoadPending"
  }
}

/** Load boards for an already approved Identity; failed delivery remains independently retryable. */
export async function loadIdentityBoards(app: App, returnPath = "/", recoverPeers?: IdentityWorkspaceRecovery,
  delivery: { catalogLoaded?: boolean; catalogReceived?(): Promise<void> } = {}): Promise<void> {
  let initialSelection = app.captureWorkspaceSelection()
  const profile = app.getCurrentProfile()
  if (!profile) throw new Error("Signed-in profile is unavailable")
  const guard = () => {
    if (!isCurrentIdentityProfile(profile) || app.getCurrentProfile()?.identity.personId !== profile.identity.personId) {
      throw new Error("Identity changed while loading boards")
    }
  }
  await refreshAvailableWorkspaces()
  let selected = await restoreBoardSelection(app, returnPath, false, initialSelection, guard, true)
  initialSelection = app.captureWorkspaceSelection()
  let showing = Promise.resolve()
  const showAvailable = () => {
    const show = showing.then(async () => {
      guard()
      await refreshAvailableWorkspaces()
      if (!selected) selected = await restoreBoardSelection(app, returnPath, false, initialSelection, guard, true)
    })
    showing = show.catch(() => {})
    return show
  }
  const availableIds = () => new Set(app.availableWorkspaces.value.map(workspace => workspace.id))
  const peerRecovery = createPeerBoardRecovery(recoverPeers, availableIds, showAvailable)
  const catalogIds = () => readEntitledBoardIds(profile.identity.personId, guard)
  if (delivery.catalogLoaded) {
    const ids = await catalogIds()
    if (ids?.length && (await missingWorkspaceIds(app, ids, guard)).length === 0) {
      await restoreBoardSelection(app, returnPath, false, initialSelection, guard)
      return
    }
  }
  let catalogFailure: { cause: unknown } | undefined
  if (!delivery.catalogLoaded) {
    if (recoverPeers) peerRecovery.startKnown(await catalogIds() ?? [])
    try {
      await stage("catalog", async () => {
        for (const config of await getIdentityReplicaConfigurations(profile.identity.personId)) {
          guard()
          if (!await createIdentityReplica(config, profile, guard, { includeRecoveryEvidence: false }).pull()) {
            throw new IdentityBoardLoadPending("Your board catalog is still loading.")
          }
        }
        await app.refreshIdentity()
        guard()
        await connectAdoptedIdentityBoards(app, guard)
        await delivery.catalogReceived?.()
      })
    } catch (cause) {
      guard()
      if (!recoverPeers) throw cause
      catalogFailure = { cause }
    }
  }
  await stage("boards", async () => {
    const entitled = await catalogIds()
    if (!entitled) throw new Error("Your board catalog is unavailable")
    const ids = new Set(entitled)
    const byWorkspace = await configuredWorkspaceCopies(profile.identity.personId, ids)
    const peers = peerRecovery.finish([...ids], !catalogFailure).catch((cause: unknown) => ({ cause }))

    const pulls = [...byWorkspace.values()].map(async configs => {
      let failure: unknown
      for (const config of configs) {
        guard()
        try {
          // A cold shared copy may need its own signed membership installed first.
          if (config.boardAccess && recoverPeers && !await peerStore.getWorkspaceCredential(config.workspaceId)) {
            await peerRecovery.routeReady(config.workspaceId)
          }
          guard()
          if (!await (await createWorkspaceMirrorReplica(app, config, guard)).pull()) {
            throw new IdentityBoardLoadPending("Your boards are still loading.")
          }
          await showAvailable()
        } catch (cause) {
          guard()
          if (!recoverPeers) throw cause
          failure = cause
        }
      }
      return failure
    })
    const storageResults = await Promise.allSettled(pulls)
    guard()
    const rejected = storageResults.find(pull => pull.status === "rejected")
    if (rejected) throw rejected.reason
    const storageFailure = storageResults.flatMap(pull => pull.status === "fulfilled" ? [pull.value] : [])
      .find(failure => failure !== undefined)
    let missing = recoverPeers ? await missingWorkspaceIds(app, [...ids], guard) : []
    // Rusty may have admitted every entitled board while peer recovery was running.
    const peerFailure = missing.length ? await peers : undefined
    if (missing.length) missing = await missingWorkspaceIds(app, missing, guard)
    await refreshAvailableWorkspaces()
    if (!catalogFailure || ids.size) await restoreBoardSelection(app, returnPath, !catalogFailure && ids.size === 0, initialSelection, guard, !!catalogFailure)
    if (missing.length) {
      throw new IdentityBoardLoadPending(`${missing.length} ${missing.length === 1 ? "board is" : "boards are"} not saved on this device; waiting for an available peer or stored copy.`,
        storageFailure ?? peerFailure?.cause)
    }
  })
  if (catalogFailure) throw catalogFailure.cause
}

async function readEntitledBoardIds(personId: string, guard: () => void): Promise<string[] | undefined> {
  const root = await defaultStorage.loadPersonalRoot()
  guard()
  if (root?.identity.personId !== personId) return
  return Object.values(root.workspaces).filter(reference => !reference.forgotten).map(reference => reference.workspaceId)
}

function createPeerBoardRecovery(recover: IdentityWorkspaceRecovery | undefined, availableIds: () => Set<string>, show: () => Promise<void>) {
  const routes = new Map<string, PromiseWithResolvers<void>>()
  const checked = new Set<string>()
  const markChecked = (id: string) => { checked.add(id); routes.get(id)?.resolve() }
  const run = (ids: string[]) => Promise.resolve().then(() => recover?.(ids, { routesChecked: markChecked, received: show }))
    .finally(() => { ids.forEach(markChecked) }).then(show)
  let known = new Set<string>()
  let early: Promise<PromiseSettledResult<void>[]> | undefined
  return {
    startKnown(ids: string[]) {
      const available = availableIds()
      known = new Set(ids.filter(id => !available.has(id)))
      if (known.size) early = Promise.allSettled([run([...known])])
    },
    async routeReady(id: string) {
      if (checked.has(id)) return
      const route = routes.get(id) ?? Promise.withResolvers<void>()
      routes.set(id, route)
      await route.promise
    },
    async finish(ids: string[], catalogReceived: boolean) {
      if (!early) return run(ids)
      const [result] = await early
      const available = availableIds()
      const remaining = ids.filter(id => !known.has(id) || catalogReceived && !available.has(id))
      if (remaining.length) await run(remaining)
      else if (result?.status === "rejected") throw result.reason
    },
  }
}

async function configuredWorkspaceCopies(personId: string, ids: Set<string>) {
  const byWorkspace = new Map<string, BlindReplicaConfig[]>()
  for (const config of await getReplicaConfigurations(personId)) {
    if (!ids.has(config.workspaceId)) continue
    const configs = byWorkspace.get(config.workspaceId) ?? []
    configs.push(config)
    byWorkspace.set(config.workspaceId, configs)
  }
  return byWorkspace
}

async function missingWorkspaceIds(app: App, ids: string[], guard: () => void): Promise<string[]> {
  const absent: string[] = []
  for (const id of ids) {
    guard()
    try { if ((await app.readWorkspaceSummary(id)).id !== id) absent.push(id) }
    catch { absent.push(id) }
  }
  return absent
}

async function restoreBoardSelection(app: App, returnPath: string, emptyCatalog: boolean,
  initialSelection: ReturnType<App["captureWorkspaceSelection"]>, guard: () => void, localOnly = false): Promise<boolean> {
  const available = app.availableWorkspaces.value
  const loaded = await readLoadedWorkspaceRoutes(app, available, guard)
  if (!initialSelection.isCurrent()) {
    // A newly created board may not be in the directory snapshot read above.
    // Its committed active projection takes precedence over this older lookup.
    const current = app.getActiveDoc()
    if (!current) return false
    const emptyDefault = isEmptyDefaultBoard(current)
    recordSelectedBoard(emptyDefault)
    return !emptyDefault
  }
  const saved = loaded.filter(workspace => !workspace.emptyDefault)
  if (localOnly && !saved.length) return false
  const eligible = saved.length ? saved : loaded
  const selected = preferredWorkspaceId(eligible, returnPath, app.activeWorkspace.id)
  if (selected) {
    if (selected !== app.activeWorkspace.id) await app.switchWorkspace(selected)
  }
  else if (emptyCatalog) await app.createWorkspaceAsync("Untitled", "blank")
  else throw new Error("Waiting for a saved copy of your boards.")
  guard()
  const emptyDefault = !selected || eligible.find(workspace => workspace.workspaceId === selected)?.emptyDefault
  recordSelectedBoard(emptyDefault)
  return !emptyDefault
}

function preferredWorkspaceId(eligible: EligibleBoardRoute[], returnPath: string, activeId: string): string | undefined {
  const route = parseBoardRouteUrl(returnPath)
  const requested = route ? resolveEligibleBoardRoute(route, eligible)?.workspaceId : undefined
  return requested ?? (eligible.some(workspace => workspace.workspaceId === activeId) ? activeId : eligible[0]?.workspaceId)
}

function recordSelectedBoard(emptyDefault: boolean | undefined): void {
  recordIdentityBrowserSignIn("selection", "completed", { selection: emptyDefault ? "empty_default" : "saved" })
}

async function readLoadedWorkspaceRoutes(app: App,
  available: readonly { id: string }[], guard: () => void): Promise<Array<EligibleBoardRoute & { emptyDefault: boolean }>> {
  const eligible: Array<EligibleBoardRoute & { emptyDefault: boolean }> = []
  for (const workspace of available) {
    guard()
    try {
      const { id, boardId, emptyDefault } = await app.readWorkspaceSummary(workspace.id, { classifyDefault: true })
      if (id === workspace.id && boardId && emptyDefault !== undefined) eligible.push({ boardId, workspaceId: id, emptyDefault })
    } catch { /* Unreadable workspaces cannot be route targets. */ }
  }
  guard()
  return eligible
}

async function stage(phase: "catalog" | "boards", operation: () => Promise<void>) {
  const started = performance.now()
  recordIdentityBrowserSignIn(phase, "started")
  try {
    await operation()
    recordIdentityBrowserSignIn(phase, "completed", { elapsedMs: performance.now() - started })
  } catch (cause) {
    const pending = cause instanceof IdentityBoardLoadPending
    recordIdentityBrowserSignIn(phase, pending ? "pending" : "failed", {
      errorCode: phase === "catalog" ? (pending ? "catalog_pending" : "catalog_failed") : (pending ? "boards_pending" : "boards_failed"),
      elapsedMs: performance.now() - started,
    })
    throw cause
  }
}
