import { createDeviceEnrollmentInvite, createPairingSecret, decodePairingFrame, encodePairingFrame,
  inspectPairingFrame } from "@meta-uber/mesh-pairing"
import { meshNetworkConnection } from "@meta-uber/mesh-transport"
import { captureIdentityProfile, canonicalizeJson, type LocalProfile } from "../domain/identity"
import { defaultStorage } from "../storage"
import { readIdentityAuthorityView } from "./identityAuthorityStore"
import { meshIngressBudgetProfile } from "../iroh"
import { subscribeIdentityDevicePreferences } from "./identityDevicePreferenceEvents"
import { readIdentityPeerRecovery, saveIdentityPeerRecovery, type IdentityPeerRecoverySource } from "./identityPeerRecoveryCatalog"
import { readIdentityWorkspaceRouteRecovery, restoreIdentityWorkspaceRoutes } from "./identityWorkspaceRouteRecovery"
import { peerStore } from "./peerStore"
import { createEnrollmentRequest, readEnrollmentRequest } from "./enrollment"
import { receiveApprovedIdentityWorkspace, serveApprovedIdentityWorkspace } from "./deviceSyncSamePersonWorkspace"
import { meshTrace } from "./meshTrace"
import type { DurableMesh } from "./durableMesh"
import type { SyncAcceptor, SyncConnection, SyncNode, SyncTransport } from "./transport"
import type { WorkspaceSetStore } from "./workspaceSet"

type Options = {
  transport: SyncTransport
  store: WorkspaceSetStore
  mesh: DurableMesh
  getProfile(): Promise<LocalProfile>
  workspaces(): { id: string; title: string }[]
  workspaceOwner?(id: string): Promise<string | undefined>
  changed(): Promise<void>
}

export type IdentityPeerRecoveryOptions = {
  routesOnly?: boolean
  routesChecked?(workspaceId: string): void
  received?(): Promise<void>
}

/** Private catalog discovers a source; the existing signed same-person bootstrap carries board history. */
export class IdentityPeerRecovery {
  private node?: SyncNode
  private acceptor?: SyncAcceptor
  private profile?: LocalProfile
  private generation = 0
  private sources: IdentityPeerRecoverySource[] = []
  private connections = new Set<SyncConnection>()
  private timer?: ReturnType<typeof setInterval>
  private unsubscribe?: () => void
  private pending?: Promise<void>
  private starting?: Promise<void>
  private retryAt = new Map<string, number>()

  constructor(private readonly options: Options) {}

  start(forRecovery = false): Promise<void> {
    if (this.starting) {
      return forRecovery ? this.starting.then(() => this.node ? undefined : this.start(true)) : this.starting
    }
    return this.starting = this.startNow(forRecovery).finally(() => { this.starting = undefined })
  }

  private async startNow(forRecovery: boolean) {
    const initialGeneration = this.generation
    const profile = captureIdentityProfile(await this.options.getProfile())
    if (initialGeneration !== this.generation) return
    if (this.profile && this.sameProfile(profile) && this.node) { await this.publishSources(); return }
    await this.close()
    const generation = ++this.generation
    // An unpaired local Identity has no recovery recipient and needs no transport.
    if (!forRecovery) {
      const authority = await readIdentityAuthorityView(profile.identity.personId)
      if (!authority?.certificates.some(certificate => certificate.payload.deviceId !== profile.device.deviceId)) return
    }
    if (generation !== this.generation) return
    const node = await this.options.transport.start()
    if (generation !== this.generation) { await node.close("Identity recovery superseded"); return }
    this.profile = profile
    this.node = node
    const acceptor = await node.accept()
    if (generation !== this.generation) { await acceptor.close(); await node.close("Identity recovery superseded"); return }
    this.acceptor = acceptor
    await this.publishSources()
    if (generation !== this.generation) return
    this.unsubscribe = subscribeIdentityDevicePreferences(personId => {
      if (personId === profile.identity.personId) void this.retry().catch(error => this.failed(error))
    })
    this.timer = setInterval(() => { void this.retry().catch(error => this.failed(error)) }, 15_000)
    void this.accept(generation).catch(error => this.failed(error))
  }

  private sameProfile(profile: LocalProfile, other = this.profile): boolean {
    return canonicalizeJson({ identity: profile.identity, device: profile.device, certificate: profile.certificate }) ===
      canonicalizeJson({ identity: other?.identity, device: other?.device, certificate: other?.certificate })
  }

  private current(generation: number, profile: LocalProfile): boolean {
    return this.generation === generation && this.profile === profile && !!this.node
  }

  private async accessibleWorkspaces(profile: LocalProfile) {
    const accessible = []
    for (const workspace of this.options.workspaces()) {
      try {
        if (await this.options.workspaceOwner?.(workspace.id) === profile.identity.personId ||
            await this.options.mesh.enrollmentGrant(workspace.id, profile)) accessible.push(workspace)
      } catch (error) {
        meshTrace("identity.peer-recovery.source.unavailable", { workspaceId: workspace.id,
          reason: error instanceof Error ? error.message : String(error) }, "warn")
      }
    }
    return accessible
  }

  private async publishSources() {
    const node = this.node
    const profile = this.profile
    if (!node || !profile) return
    const accessible = await this.accessibleWorkspaces(profile)
    if (this.node !== node || this.profile !== profile) return
    const now = Date.now()
    const endpoint = node.endpointId
    const next = accessible.map(workspace => this.sources.find(source => source.workspaceId === workspace.id &&
      Date.parse(source.invite.expiresAt) > now + 5 * 60_000) ?? { workspaceId: workspace.id,
      invite: createDeviceEnrollmentInvite(endpoint, createPairingSecret(), profile) })
    if (canonicalizeJson(next) === canonicalizeJson(this.sources)) return
    this.sources = next
    await saveIdentityPeerRecovery(profile.identity.personId, next)
  }

  private async retry() {
    if (this.pending) return this.pending
    const run = (async () => {
      if (!this.profile || !this.sameProfile(await this.options.getProfile())) { await this.start(); return }
      await this.publishSources()
      const root = await defaultStorage.loadPersonalRoot()
      const profile = this.profile
      if (!profile || root?.identity.personId !== profile.identity.personId) return
      const workspaceIds = Object.values(root.workspaces).filter(reference => !reference.forgotten).map(reference => reference.workspaceId)
      await this.restoreRoutes(workspaceIds, profile)
      await this.recoverNow(workspaceIds)
    })()
    return this.trackRecovery(run)
  }

  async recover(workspaceIds: string[], options: IdentityPeerRecoveryOptions = {}): Promise<void> {
    const inFlight = this.pending
    const profile = captureIdentityProfile(await this.options.getProfile())
    await this.restoreRoutes(workspaceIds, profile, options.routesChecked)
    if (options.routesOnly || !this.sameProfile(profile, await this.options.getProfile())) return
    await this.start(true)
    if (!this.sameProfile(profile)) return
    const previous = this.pending ?? inFlight
    if (!previous) this.retryAt.clear()
    await this.trackRecovery(Promise.resolve(previous).then(() => this.recoverNow(workspaceIds, options)))
  }

  private async trackRecovery(run: Promise<void>) {
    this.pending = run
    try { await run }
    finally { if (this.pending === run) this.pending = undefined }
  }

  private async recoverNow(workspaceIds: string[], options: IdentityPeerRecoveryOptions = {}) {
    const profile = this.profile
    const node = this.node
    if (!profile || !node) return
    const generation = this.generation
    const isCurrent = () => this.current(generation, profile)
    const candidates = await readIdentityPeerRecovery(profile.identity.personId)
    for (const workspaceId of new Set(workspaceIds)) {
      if (!isCurrent()) return
      try { await this.options.store.read(workspaceId); continue }
      catch { /* A catalog reference is not a retained board copy. */ }
      for (const source of candidates.filter(source => source.workspaceId === workspaceId &&
        source.invite.issuerDeviceId !== profile.device.deviceId && source.invite.issuerPersonId === profile.identity.personId)) {
        if ((this.retryAt.get(source.invite.invitationId) ?? 0) > Date.now()) continue
        try {
          await this.withConnection(async () => meshNetworkConnection(await node.dial(source.invite.issuerEndpoint), meshIngressBudgetProfile()),
            async (connection, active) => {
              const stream = await connection.openStream()
              await stream.send(encodePairingFrame("enroll-request", source.invite.secret, await createEnrollmentRequest(source.invite, profile)))
              await stream.closeSend()
              const bytes = decodePairingFrame(await stream.read(), "enroll-approved", source.invite.secret)
              await receiveApprovedIdentityWorkspace({ profile, mesh: this.options.mesh, store: this.options.store,
                connection, invite: source.invite, bytes, expectedWorkspaceId: workspaceId, getProfile: this.options.getProfile,
                isCurrent: () => isCurrent() && active(),
                received: async receivedId => {
                  if (receivedId !== workspaceId) throw new Error("Identity peer returned another workspace")
                  await this.options.changed()
                  await options.received?.()
                } })
            })
          meshTrace("identity.peer-recovery.completed", { workspaceId, sourceDeviceId: source.invite.issuerDeviceId })
          break
        } catch (error) {
          this.retryAt.set(source.invite.invitationId, Date.now() + 30_000)
          meshTrace("identity.peer-recovery.pending", { workspaceId, reason: error instanceof Error ? error.message : String(error) }, "warn")
        }
      }
    }
  }

  private async restoreRoutes(workspaceIds: string[], profile: LocalProfile, checked?: (id: string) => void) {
    const routeRecovery = await readIdentityWorkspaceRouteRecovery(profile.identity.personId)
    for (const id of new Set(workspaceIds)) {
      if (!this.sameProfile(profile, await this.options.getProfile())) return
      await this.restoreWorkspaceRoute(id, profile, routeRecovery.envelopes)
      checked?.(id)
    }
  }

  private async restoreWorkspaceRoute(workspaceId: string, profile: LocalProfile,
    envelopes: Awaited<ReturnType<typeof readIdentityWorkspaceRouteRecovery>>["envelopes"]) {
    try {
      await restoreIdentityWorkspaceRoutes({ mesh: this.options.mesh, envelopes, workspaceIds: [workspaceId], profile,
        readCredential: id => peerStore.getWorkspaceCredential(id) })
    } catch (error) {
      meshTrace("identity.workspace-routes.pending", { workspaceId,
        reason: error instanceof Error ? error.message : String(error) }, "warn")
    }
  }

  private async accept(generation: number) {
    while (this.acceptor && generation === this.generation) {
      const raw = await this.acceptor.accept()
      if (!raw) return
      const connection = meshNetworkConnection(raw, meshIngressBudgetProfile())
      if (this.connections.size >= 2) { await connection.close(); continue }
      void this.withConnection(async () => connection, async (peer, active) => {
        const profile = this.profile!
        const stream = await peer.acceptStream()
        const frame = await stream.read()
        const header = inspectPairingFrame(frame)
        const source = this.sources.find(source => source.invite.secret === header.secret && Date.parse(source.invite.expiresAt) > Date.now())
        if (header.type !== "enroll-request" || !source) throw new Error("Unknown Identity recovery invitation")
        const guest = await readEnrollmentRequest(decodePairingFrame(frame, "enroll-request", source.invite.secret), source.invite)
        if (!guest.identityAuthorityView) throw new Error("Recovery requires an already approved Identity device")
        const workspace = (await this.accessibleWorkspaces(profile)).find(workspace => workspace.id === source.workspaceId)
        if (!workspace) throw new Error("Source no longer has access to this workspace")
        await serveApprovedIdentityWorkspace({ profile, workspace, mesh: this.options.mesh, store: this.options.store,
          stream, connection: peer, invite: source.invite, guest, getProfile: this.options.getProfile,
          isCurrent: () => this.current(generation, profile) && active() })
      }).catch(error => this.failed(error))
    }
  }

  private async withConnection(open: () => Promise<SyncConnection>, operation: (connection: SyncConnection, active: () => boolean) => Promise<void>) {
    let connection: SyncConnection | undefined
    let expired = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let rejectDeadline: (error: Error) => void = () => {}
    const timeout = () => { expired = true; rejectDeadline(new Error("Identity peer recovery timed out; retry remains available")) }
    try {
      await Promise.race([(async () => {
        connection = await open()
        if (expired) { await connection.close(); return }
        this.connections.add(connection)
        if (timer) clearTimeout(timer)
        timer = setTimeout(timeout, 120_000)
        await operation(connection, () => !expired && this.connections.has(connection!))
      })(), new Promise<never>((_, reject) => {
        rejectDeadline = reject
        timer = setTimeout(timeout, 15_000)
      })])
    } finally {
      if (timer) clearTimeout(timer)
      if (connection) { this.connections.delete(connection); await connection.close().catch(() => {}) }
    }
  }

  private failed(error: unknown) {
    meshTrace("identity.peer-recovery.failed", { reason: error instanceof Error ? error.message : String(error) }, "warn")
  }

  async close() {
    this.generation++
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.unsubscribe?.()
    this.unsubscribe = undefined
    const node = this.node
    const acceptor = this.acceptor
    this.node = undefined
    this.acceptor = undefined
    this.profile = undefined
    this.sources = []
    await Promise.all([...this.connections].map(connection => connection.close().catch(() => {})))
    this.connections.clear()
    await acceptor?.close().catch(() => {})
    await node?.close("Identity recovery closed").catch(() => {})
  }
}
