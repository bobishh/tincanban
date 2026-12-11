import { listPendingWorkspaceDepartures } from "../storageWorkspaceDeparture"
import { routedOwnerWorkspaceIds } from "./durableMeshDialRoutes"
import { sha256Base64Url, type LocalProfile} from "../domain/identity"
import { inspectDocument } from "./workspaceDocumentWorkerClient"
import type { DeviceCertificate, WorkspaceGrant } from "../domain/model"
import { BrowserMeshHandshake, BrowserMeshOutgoingHandshake, BrowserMeshLifecycle, MeshHandshakeCodec, type MeshHandshakePayload } from "@meta-uber/mesh-runtime"
import { defaultProofStore } from "../domain/proofs"
import { startPersistentNode } from "./persistentNode"
import { meshNetworkConnection as networkConnection } from "@meta-uber/mesh-transport"
import { meshIngressBudgetProfile } from "../iroh"
import { meshRustRuntime, type RustMeshAuthenticatedSessions } from "@meta-uber/mesh-replication/runtime"
import { createPeerAdvertisement,
  verifyWorkspaceMemberBundle, type WorkspaceMemberBundle, type WorkspaceOwnershipTransfer,
  type WorkspaceSuccessionPolicy, type WorkspaceSuccessionVote, type WorkspaceSuccessionClaim,
  type WorkspaceDeparture, type WorkspaceDeviceRevocation } from "./meshRecords"
import { type PeerStore, type WorkspaceMeshCredential, type WorkspacePeerRecord } from "./peerStore"
import type { SyncConnection, SyncNode, DuplexStream } from "./transport"
import { DurableMeshBase, MeshNodeRestart, assertRequiredMeshCapabilities, CAUSAL_WRITE_ADMISSION_CAPABILITY, hasLeftWorkspace, departures, deviceRevocations, revocations, ownershipTransfers, successionPolicy, successionVotes, successionClaims, ownerAuthorities, uniqueCertificates, type DurableMeshOptions, type MeshWorkspaceEnvelope } from "./durableMeshBase"
import { DurableMeshAuthority } from "./durableMeshAuthority"
import { subscribeIdentityDevicePreferences } from "./identityDevicePreferenceEvents"
import { meshRecordSigning } from "./meshRecordSigning"
import { pruneInvalidStoredPeers } from "./durableMeshPeerAdmission"
import { WorkspaceConnectionConflict } from "./identityWorkspaceRouteRecovery"

type InstallSessionArguments = [
  workspaceId: string,
  deviceId: string,
  instanceId: string,
  remoteIssuedAt: string,
  remoteRouteSequence: number | undefined,
  direction: "incoming" | "outgoing",
  connection: SyncConnection,
  heartbeatSupported?: boolean,
  connectionId?: string,
  ownershipReceiptSupported?: boolean,
  remotePersonId?: string,
  ownerWorkspaceSupported?: boolean,
  ownerWorkspaceOfferFrame?: "mesh-owner-workspace-offer" | "mesh-owner-workspace-offer-page-v1",
  remoteEndpoint?: string,
]

type IncomingPeer = {
  deviceId: string
  instanceId: string
  issuedAt: string
  routeSequence?: number
  personId: string
  endpoint: string
}

export abstract class DurableMeshHandshake extends DurableMeshAuthority {
  protected readonly identityPreferenceConnections = new WeakSet<SyncConnection>()
  private readonly identityPreferenceCredentials = new WeakMap<WorkspaceMeshCredential, boolean>()
  private offlineHandler: (() => void) | undefined
  private authenticatedSessions: RustMeshAuthenticatedSessions | undefined

  protected abstract publishWorkspace(workspaceId: string): Promise<void>

  /** Probe saved alternatives without replacing credentials or admitting unverified routes. */
  async probeWorkspaceConnection(envelope: MeshWorkspaceEnvelope, profile: LocalProfile, grant?: WorkspaceGrant): Promise<boolean> {
    const workspaceId = envelope.workspaceId
    // A probe needs retained authority/history. A clean device can first receive
    // its signed copy through Rusty or same-person enrollment.
    try { await this.options.workspaceStore.read(workspaceId) } catch { return false }
    const credential = meshRustRuntime().state.planInvitationCredential({ workspaceId, envelope,
      previousCredential: await this.store.getWorkspaceCredential(workspaceId),
      previousAuthority: await this.store.getWorkspaceAuthority(workspaceId), localPersonId: profile.identity.personId,
      localGrant: grant ?? null, updatedAt: new Date().toISOString() }) as WorkspaceMeshCredential
    const peers = envelope.peers.filter(peer => peer.advertisement.payload.deviceId !== profile.device.deviceId)
    if (!peers.length) return false
    const node = await this.options.transport.start()
    try {
      const own = await createPeerAdvertisement(profile, workspaceId, node.endpointId, {
        certificates: uniqueCertificates(profile, await defaultProofStore.listCertificates()), grant,
        ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
        instanceId: `probe-${crypto.randomUUID()}` })
      for (const peer of peers) {
        let connection: SyncConnection | undefined
        let expired = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const ensureActive = () => { if (expired) throw new Error("Connection probe expired") }
        const handshake = new BrowserMeshOutgoingHandshake<WorkspaceMeshCredential, IncomingPeer>({
          secret: value => value.transportSecret, workspaceId: value => value.workspaceId,
          request: value => this.incomingResponse(value, "", own),
          mergeAuthority: async value => { ensureActive(); return value },
          verifyPeer: (value, bundle) => { ensureActive(); return this.verifyIncomingPeer(value, bundle) },
          admit: (value, response, endpoint) => { ensureActive(); return this.admitSignedPeer(value, response, endpoint) },
          putVerifiedBundle: async () => { ensureActive() }, trace: (event, detail, level) => this.trace(event, detail, level),
        }, this.handshakeCodec)
        try {
          await Promise.race([(async () => {
            // A probe endpoint has no established WebRTC session with the saved peer.
            const dial = node.dialRelay ?? node.dial
            connection = networkConnection(await dial.call(node, peer.advertisement.payload.endpoint), meshIngressBudgetProfile())
            if (expired) { await connection.close(); throw new Error("Connection probe expired") }
            await handshake.exchange(connection, credential, this.connectionId("outgoing"), peer.advertisement.payload.deviceId)
          })(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => { expired = true; reject(new Error("Connection probe timed out")) }, 5_000)
          })])
          const current = await this.options.getProfile()
          return current.identity.personId === profile.identity.personId && current.device.deviceId === profile.device.deviceId
        } catch {
          // One unavailable or rejected candidate cannot discard the other keys.
        } finally {
          if (timer) clearTimeout(timer)
          expired = true
          if (connection) {
            this.removeAuthenticatedPeer(workspaceId, connection.remoteEndpointId ?? "")
            await connection.close().catch(() => {})
          }
        }
      }
      return false
    } finally { await node.close("Connection probe complete").catch(() => {}) }
  }

  private subscribeWorkspaceUpdates() {
    return subscribeIdentityDevicePreferences(() => { void this.publishAll() })
  }

  protected rustAuthenticatedSessions(): RustMeshAuthenticatedSessions {
    return this.authenticatedSessions ??= meshRustRuntime().createMeshAuthenticatedSessions()
  }

  protected removeAuthenticatedPeer(workspaceId: string, endpoint: string): void {
    if (endpoint) this.authenticatedSessions?.remove(workspaceId, endpoint)
  }

  protected async admitSignedPeer(credential: WorkspaceMeshCredential, handshake: MeshHandshakePayload, remoteEndpointId: string) {
    const bytes = await this.options.workspaceStore.read(credential.workspaceId)
    const { id, ownerPersonId: genesisOwnerPersonId } = await inspectDocument({ kind: "metadata", bytes })
    if (id !== credential.workspaceId) throw new Error("Mesh document does not match workspace")
    const genesisOwner = ownerAuthorities(credential).find(owner => owner.personId === genesisOwnerPersonId)
    if (!genesisOwner) throw new Error("Workspace genesis owner is unavailable")
    return this.rustAuthenticatedSessions().admit(handshake, {
      workspaceId: credential.workspaceId, genesisOwner, genesisEpoch: 1,
      expectedCurrentOwner: { personId: credential.ownerPersonId, publicKey: credential.ownerPublicKey,
        certificates: credential.ownerCertificates },
      document: bytes,
      ownershipTransfers: ownershipTransfers(credential), successionClaims: successionClaims(credential),
      revocations: revocations(credential),
      deviceRevocations: deviceRevocations(credential).map(value => ({ record: value.record, signer: value.authority })),
      departures: departures(credential),
    }, remoteEndpointId, Date.now())
  }

  constructor(options: DurableMeshOptions) {
    super(options)
    this.lifecycle = new BrowserMeshLifecycle({
      canStart: () => this.canStartRuntime(),
      acquireInstance: () => this.acquireInstance(),
      runOnce: signal => this.runMeshOnce(signal),
      shutdown: () => this.shutdown(),
      trace: (event, detail, level) => this.trace(event, detail, level),
      reportRestart: error => this.reportRestart(error),
      notify: () => this.notify(),
      retryChanged: () => this.options.onRetryChange?.({}),
    })
  }

  protected abstract dialLoop(signal: AbortSignal): Promise<void>

  async start(): Promise<void> { await this.lifecycle!.start() }

  async stop(releaseInstance = true): Promise<void> {
    await this.lifecycle!.stop(releaseInstance, async () => {
      await this.releaseInstance?.()
      this.releaseInstance = undefined
    })
  }

  protected async canStartRuntime(): Promise<boolean> {
    const credentials = await this.store.listWorkspaceCredentials()
    if (credentials.length > 0) {
      if (this.adoptedNode) return true
      const profile = await this.options.getProfile()
      const workspaceIds = new Set(credentials.map(credential => credential.workspaceId))
      const peers = await this.store.listPeers()
      if (peers.some(peer => workspaceIds.has(peer.workspaceId) && peer.deviceId !== profile.device.deviceId)) return true
      return (await listPendingWorkspaceDepartures()).some(pending => workspaceIds.has(pending.workspaceId) && pending.personId === profile.identity.personId)
    }
    await this.adoptedNode?.close("No mesh credentials").catch(() => {})
    this.adoptedNode = undefined
    return false
  }

  protected reportRestart(error: unknown): void {
    if (error instanceof MeshNodeRestart) {
      this.trace("node.restart", { reason: error.reason })
    } else {
      this.report("Mesh restart", error)
      console.warn("Durable mesh restarting", error)
    }
  }

  protected async shutdown() {
    this.trace("node.shutdown", { sessions: this.sessions.size, pendingIncoming: this.pendingIncomingConnections })
    this.stopWatch?.()
    this.stopWatch = undefined
    this.options.workspacePeers?.stop()
    this.activeWorkspaceIds = undefined
    const offline = this.offlineHandler
    this.offlineHandler = undefined
    if (offline && typeof window !== "undefined") window.removeEventListener("offline", offline)
    const node = this.node
    this.node = undefined
    const acceptor = this.acceptor
    this.acceptor = undefined
    const adopted = this.adoptedNode
    this.adoptedNode = undefined
    try {
      this.gossip.closeAll()
      await this.dropSessions()
    } finally {
      try {
        this.authenticatedSessions?.clear()
        this.runtimeState?.stop()
        await this.gossip.waitForRefreshes()
        this.gossip.closeAll()
      } finally {
        await acceptor?.close().catch(() => {})
        await node?.close("Mesh stopped").catch(() => {})
        if (adopted !== node) await adopted?.close("Mesh stopped").catch(() => {})
      }
    }
    await this.notify()
  }

  protected async runMeshOnce(signal: AbortSignal): Promise<void> {
    this.currentRunId = ++this.runSequence
    this.trace("run.start")
    const storedCredentials = await this.store.listWorkspaceCredentials()
    const profile = await this.options.getProfile()
    const ownedWorkspaceIds = await this.options.getOwnedWorkspaceIds?.() ?? []
    if (signal.aborted || (storedCredentials.length === 0 && ownedWorkspaceIds.length === 0)) return
    let credentials = await this.activeCredentialsForProfile(storedCredentials, profile)
    if (signal.aborted) return
    if (credentials.length === 0 && ownedWorkspaceIds.length === 0 && !storedCredentials.some(credential =>
      hasLeftWorkspace(credential, profile.identity.personId, credential.localGrant as WorkspaceGrant | undefined))) return
    const adoptedNode = this.adoptedNode
    this.adoptedNode = undefined
    const node = adoptedNode ?? await startPersistentNode(this.options.transport, this.store, this.instanceId)
    if (signal.aborted) return void node.close("Mesh cancelled")
    this.node = node
    this.trace("node.started", { source: adoptedNode ? "adopted" : "instance", endpoint: node.endpointId.slice(0, 8) })
    if (ownedWorkspaceIds.length > 0) credentials = await this.prepareOwnedWorkspaces(ownedWorkspaceIds, node, profile)
    await this.prepareCredentials(credentials, profile, node.endpointId)
    this.acceptor = await node.accept()
    const offline = () => { void this.dropSessions() }
    this.offlineHandler = offline
    if (typeof window !== "undefined") window.addEventListener("offline", offline)
    this.stopWatch = this.subscribeWorkspaceUpdates()
    await this.superviseNode(signal)
  }

  private async superviseNode(signal: AbortSignal): Promise<void> {
    const run = new AbortController()
    const cancel = () => run.abort()
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) cancel()
    try {
      const ended = await Promise.race([
        this.acceptLoop(run.signal).then(() => "accept"),
        this.dialLoop(run.signal).then(() => "dial"),
      ])
      if (!signal.aborted) throw new MeshNodeRestart(`${ended} loop closed`)
    } finally {
      cancel()
      signal.removeEventListener("abort", cancel)
    }
  }

  protected async prepareOwnedWorkspaces(ids: string[], node: SyncNode, profile: LocalProfile): Promise<WorkspaceMeshCredential[]> {
    for (const workspaceId of ids) {
      try { await this.ensureOwnerWorkspaces([workspaceId], node.endpointId, profile) }
      catch (error) {
        if (!(error instanceof WorkspaceConnectionConflict)) throw error
        this.trace("workspace.connection.pending", { workspaceId }, "warn")
      }
    }
    return this.activeCredentialsForProfile(await this.store.listWorkspaceCredentials(), profile)
  }

  protected async prepareCredentials(credentials: WorkspaceMeshCredential[], profile: LocalProfile, endpoint: string): Promise<void> {
    const certificates = uniqueCertificates(profile, await defaultProofStore.listCertificates())
    for (let credential of credentials) {
      credential = await this.refreshOwnerCertificates(credential, profile, certificates)
      await this.refreshOwnBundle(credential, profile, endpoint, certificates)
      await this.pruneInvalidStoredPeers(credential, profile.device.deviceId)
      await this.announceWorkspaceRoute(credential, profile)
      // Diagnostic hashing must never delay or fail connection preparation.
      void sha256Base64Url(new TextEncoder().encode(credential.transportSecret)).then(credentialId =>
        this.trace("credential.prepared", { workspaceId: credential.workspaceId, localDeviceId: profile.device.deviceId,
          localEndpointId: endpoint, credentialId })).catch(() => {})
    }
  }

  protected async announceWorkspaceRoute(credential: WorkspaceMeshCredential, profile: LocalProfile): Promise<void> {
    const node = this.node
    const peers = this.options.workspacePeers
    if (!node || !peers || typeof window === "undefined") return
    const journalKey = (route: WorkspacePeerRecord) => `journal:${this.peerKey(route.workspaceId, route.deviceId, route.instanceId)}`
    await peers.attach({ node, credential, profile, peer: await this.ownBundle(credential),
      dialBrowserPeer: route => this.reconnectPolicy.dial(node, journalKey(route), route.endpoint),
      recordBrowserPeerFailure: route => {
        if (this.node === node && !this.stopped) this.reconnectPolicy.recordFailure(journalKey(route), true)
      },
      peers: () => this.peerInstances(credential.workspaceId), ensureCurrent: () => {
        if (this.stopped || this.node !== node) throw new Error("Workspace transport changed")
      } })
  }

  protected async dropSessions() {
    const sessions = [...this.sessions.values()]
    await Promise.allSettled(sessions.map(entry => entry.evict("mesh stopped")))
    await this.notify()
  }

  protected async acceptLoop(signal: AbortSignal) {
    this.trace("accept.loop.started")
    while (!signal.aborted && this.acceptor) {
      try {
        const raw = await this.acceptor.accept()
        if (!raw) {
          this.trace("accept.loop.closed")
          return
        }
        const connectionId = this.connectionId("incoming")
        this.pendingIncomingConnections += 1
        this.trace("accept.connection", { connectionId })
        void this.acceptConnection(networkConnection(raw, meshIngressBudgetProfile()), signal, undefined, connectionId).finally(() => {
          this.pendingIncomingConnections = Math.max(0, this.pendingIncomingConnections - 1)
        })
      } catch (error) {
        if (!signal.aborted) {
          this.trace("accept.failed", { reason: error instanceof Error ? error.message : String(error) }, "warn")
          throw new MeshNodeRestart(`accept failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  protected readonly handshakeCodec = new MeshHandshakeCodec()
  private readonly browserHandshake = new BrowserMeshHandshake<WorkspaceMeshCredential, IncomingPeer>({
    credentials: () => this.store.listWorkspaceCredentials(),
    secret: credential => credential.transportSecret,
    workspaceId: credential => credential.workspaceId,
    mergeAuthority: (credential, request) => this.mergeIncomingAuthority(credential, request),
    localPeer: async credential => {
      const profile = await this.options.getProfile()
      return { personId: profile.identity.personId, deviceId: profile.device.deviceId,
        grant: credential.localGrant as WorkspaceGrant | undefined }
    },
    verifyPeer: (credential, bundle) => this.verifyIncomingPeer(credential, bundle),
    admit: (credential, request, remoteEndpointId) => this.admitSignedPeer(credential, request, remoteEndpointId),
    revocations: credential => revocations(credential),
    ownBundle: credential => this.ownBundle(credential),
    response: (credential, remotePersonId) => this.incomingResponse(credential, remotePersonId),
    putVerifiedBundle: (credential, bundle) => this.putVerifiedBundle(credential, bundle),
    install: ({ credential, remote, connection, features, connectionId }) => {
      if (this.identityPreferenceCredentials.get(credential)) this.identityPreferenceConnections.add(connection as SyncConnection)
      return this.installSession(
      credential.workspaceId, remote.deviceId, remote.instanceId, remote.issuedAt, remote.routeSequence,
      "incoming", connection as SyncConnection, features.heartbeatSupported,
      connectionId, features.ownershipReceiptSupported, remote.personId, features.ownerWorkspaceSupported, features.ownerWorkspaceOfferFrame,
      remote.endpoint)
    },
    afterInstalled: ({ credential, remote, request, connection, features }) =>
      this.afterIncomingInstall(credential, remote, request.ownerWorkspaceIds, connection as SyncConnection, features.ownerWorkspaceOfferFrame),
    trace: (event, detail, level) => this.trace(event, detail, level),
    failed: (stage, error) => this.reportProtocolFailure(stage, error),
  }, this.handshakeCodec)

  protected abstract installSession(...args: InstallSessionArguments): Promise<boolean>

  async acceptOnInvitationNode(connection: SyncConnection, stream: DuplexStream, frame: Uint8Array) {
    await this.acceptConnection(connection, undefined, { stream, frame }, this.connectionId("incoming"))
    const entry = [...this.sessions.values()].find(item => item.connection === connection)
    if (!entry) return
    const unsubscribe = this.options.workspace.subscribe?.(() => {
      void this.publishAll()
    })
    void entry.session.done.then(() => unsubscribe?.(), () => unsubscribe?.())
  }

  protected async acceptConnection(connection: SyncConnection, signal?: AbortSignal,
    initial?: { stream: DuplexStream; frame: Uint8Array }, connectionId = this.connectionId("incoming")) {
    const acceptControl = async (frame?: { stream: DuplexStream; frame: Uint8Array }) => {
      await this.browserHandshake.accept(connection, frame, connectionId, signal)
    }
    if (initial || !this.options.workspacePeers) return acceptControl(initial)
    try {
      await this.options.workspacePeers.accept(connection, signal, acceptControl)
    } catch (error) {
      if (!signal?.aborted) this.reportProtocolFailure("Incoming workspace", error)
      await connection.close().catch(() => undefined)
    }
  }

  protected async mergeIncomingAuthority(credential: WorkspaceMeshCredential, request: {
    departures?: WorkspaceDeparture[]; deviceRevocations?: WorkspaceDeviceRevocation[]; capabilities?: string[];
    ownershipTransfers?: WorkspaceOwnershipTransfer[];
    successionPolicy?: WorkspaceSuccessionPolicy; successionVotes?: WorkspaceSuccessionVote[]; successionClaims?: WorkspaceSuccessionClaim[]
  }): Promise<WorkspaceMeshCredential> {
    const workspaceId = credential.workspaceId
    const effects: Record<string, () => Promise<void>> = {
      validateCapabilities: async () => { assertRequiredMeshCapabilities(request.capabilities) },
      deviceRevocations: () => this.mergeDeviceRevocations(credential, request.deviceRevocations ?? []),
      departures: () => this.mergeDepartures(credential, request.departures ?? []),
      ownershipTransfers: async () => { credential = await this.mergeOwnershipTransfers(credential, request.ownershipTransfers ?? []) },
      succession: async () => { await this.mergeSuccessionState(credential, request.successionPolicy,
        request.successionVotes ?? [], request.successionClaims ?? []) },
      refreshCredential: async () => { credential = await this.store.getWorkspaceCredential(workspaceId) ?? credential },
    }
    for (const action of meshRustRuntime().state.planMeshHandshakeAuthorityImport()) {
      const effect = effects[action]
      if (!effect) throw new Error(`Unexpected handshake authority action: ${action}`)
      await effect()
    }
    const current = await this.store.getWorkspaceCredential(workspaceId) ?? credential
    const profile = await this.options.getProfile()
    if (!hasLeftWorkspace(current, profile.identity.personId, current.localGrant as WorkspaceGrant | undefined)) {
      await this.reclassifyWorkspaceAuthority(workspaceId, "peer")
    }
    this.identityPreferenceCredentials.set(current, request.capabilities?.includes("identity-device-preferences-v1") ?? false)
    return current
  }

  protected async verifyIncomingPeer(credential: WorkspaceMeshCredential, bundle: WorkspaceMemberBundle): Promise<IncomingPeer> {
    const remote = await verifyWorkspaceMemberBundle(bundle, { workspaceId: credential.workspaceId,
      ownerPersonId: credential.ownerPersonId, ownerPublicKey: credential.ownerPublicKey,
      ownerCertificates: credential.ownerCertificates as DeviceCertificate[], ownerHistory: ownerAuthorities(credential).slice(1) })
    const payload = remote.advertisement.payload
    return { deviceId: payload.deviceId, instanceId: payload.instanceId ?? "legacy", issuedAt: payload.issuedAt,
      routeSequence: payload.routeSequence, personId: payload.personId, endpoint: payload.endpoint }
  }

  protected async incomingResponse(credential: WorkspaceMeshCredential, remotePersonId: string, own?: WorkspaceMemberBundle): Promise<MeshHandshakePayload> {
    const profile = await this.options.getProfile()
    const ownerWorkspaceIds = meshRustRuntime().state.shouldAdvertiseOwnerWorkspaceIds(
      credential.ownerPersonId, profile.identity.personId, remotePersonId)
      ? await routedOwnerWorkspaceIds(this.store, profile) : undefined
    return this.validateHandshake({ workspaceId: credential.workspaceId, peer: own ?? await this.ownBundle(credential),
      ownershipTransfers: ownershipTransfers(credential), successionPolicy: successionPolicy(credential),
      successionVotes: successionVotes(credential), successionClaims: successionClaims(credential),
      revocations: revocations(credential), deviceRevocations: deviceRevocations(credential), departures: departures(credential),
      ownerWorkspaceIds, capabilities: [...this.handshakeCodec.capabilities(), CAUSAL_WRITE_ADMISSION_CAPABILITY, "identity-device-preferences-v1"] }, credential.workspaceId)
  }

  protected async afterIncomingInstall(credential: WorkspaceMeshCredential, remote: IncomingPeer,
    ownerWorkspaceIds: string[] | undefined, connection: SyncConnection,
    ownerWorkspaceOfferFrame: "mesh-owner-workspace-offer" | "mesh-owner-workspace-offer-page-v1" | undefined): Promise<void> {
    await this.refreshWorkspaceGossip(credential.workspaceId)
    await this.offerMissingOwnerWorkspaces(connection, credential.transportSecret, ownerWorkspaceIds, remote.personId, remote.deviceId,
      ownerWorkspaceOfferFrame)
  }

  protected validateHandshake(raw: unknown, workspaceId: string): MeshHandshakePayload {
    return this.handshakeCodec.validate(raw, workspaceId)
  }

  protected async ownBundle(credential: WorkspaceMeshCredential) {
    const profile = await this.options.getProfile()
    const peers = await this.peerInstances(credential.workspaceId)
    let own = this.selectLocalHandshakePeer(peers, profile.device.deviceId)
    if (!own) {
      const fallback = await this.store.getPeer(credential.workspaceId, profile.device.deviceId)
      const departed = hasLeftWorkspace(credential, profile.identity.personId, credential.localGrant as WorkspaceGrant | undefined)
      own = departed && fallback?.personId === profile.identity.personId
        ? fallback : fallback ? this.selectLocalHandshakePeer([fallback], profile.device.deviceId) : undefined
    }
    if (!own?.advertisement) throw new Error("Missing local peer advertisement")
    return own.advertisement as WorkspaceMemberBundle
  }

  protected async refreshOwnBundle(credential: WorkspaceMeshCredential, profile: LocalProfile,
    endpoint: string, certificates: DeviceCertificate[]) {
    let current = await this.localPeerInstance(credential.workspaceId, profile.device.deviceId)
    // Device enrollment keeps the browser's device key while replacing its person identity.
    // Never let the old identity win PeerStore's timestamp merge for the same device key.
    if (current && current.personId !== profile.identity.personId) {
      await this.store.removePeer(credential.workspaceId, profile.device.deviceId)
      current = null
    }
    let bundle = current?.advertisement as WorkspaceMemberBundle | undefined
    if (bundle) {
      try {
        await verifyWorkspaceMemberBundle(bundle, {
          workspaceId: credential.workspaceId, ownerPersonId: credential.ownerPersonId,
          ownerPublicKey: credential.ownerPublicKey, ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
          ownerHistory: ownerAuthorities(credential).slice(1),
          allowStaleRoute: true,
        })
      } catch {
        await this.store.removePeer(credential.workspaceId, profile.device.deviceId)
        current = null
        bundle = undefined
      }
    }
    const localGrant = credential.localGrant as WorkspaceGrant | undefined
    const agent = (typeof navigator !== "undefined" ? navigator.userAgent : "").trim().slice(0, 256) || null
    const signing = await meshRecordSigning(profile, credential, { kind: "advertisement" }, this.store)
    const reusable = meshRustRuntime().state.canReuseMemberBundle({ bundle: bundle ?? null,
      currentPeer: current ?? null, credential, localPersonId: profile.identity.personId,
      localPublicKey: profile.identity.publicKey, expectedDeviceName: profile.device.displayName.slice(0, 256),
      expectedUserAgent: agent, endpoint, instanceId: this.instanceId, certificates: signing.certificates,
      localGrant: localGrant ?? null, nowMs: Date.now(), renewMs: DurableMeshBase.ROUTE_RENEW_MS })
    if (reusable) return bundle
    const sequenceStore = this.store as PeerStore & {
      nextInstanceAdvertisementSequence?: (instanceId: string) => Promise<number>
    }
    const routeSequence = sequenceStore.nextInstanceAdvertisementSequence
      ? await sequenceStore.nextInstanceAdvertisementSequence(this.instanceId)
      : Date.now()
    const now = Date.now()
    const next = await createPeerAdvertisement(profile, credential.workspaceId, endpoint, {
      signing,
      certificates,
      grant: localGrant,
      ownerPublicKey: credential.ownerPublicKey,
      ownerCertificates: credential.ownerCertificates as DeviceCertificate[],
      ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      routeSequence,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DurableMeshBase.ROUTE_LEASE_MS).toISOString(),
    })
    await this.putVerifiedBundle(credential, next)
    return next
  }

  private async localPeerInstance(workspaceId: string, deviceId: string): Promise<WorkspacePeerRecord | null> {
    const peers = await this.peerInstances(workspaceId)
    return this.selectLocalHandshakePeer(peers, deviceId) ?? this.store.getPeer(workspaceId, deviceId)
  }

  private selectLocalHandshakePeer(peers: WorkspacePeerRecord[], deviceId: string): WorkspacePeerRecord | undefined {
    const index = meshRustRuntime().state.selectMeshHandshakeBundle(peers, deviceId, this.instanceId)
    return index === null ? undefined : peers[index]
  }
  protected pruneInvalidStoredPeers(credential: WorkspaceMeshCredential, localDeviceId: string) {
    return pruneInvalidStoredPeers(this.store, credential, localDeviceId, route => this.clearRouteReconnects(route))
  }
}
