import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { isMeshNetworkFailure, meshNetworkConnection } from "@meta-uber/mesh-transport"
import { BrowserWorkspaceRuntime, readWorkspacePeerOrPairing } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { meshIngressBudgetProfile } from "../iroh"
import { defaultStorage } from "../storage"
import { decodeWorkspaceBlobProof, encodeWorkspaceBlobProof, prepareWorkspaceBlobOutboard } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { blobRequestSigning } from "./blobRequestSigning"
import { meshTrace } from "./meshTrace"
import { readDurableMeshTransferAuthority } from "./durableMeshTransferAuthority"
import type { WorkspaceMemberBundle } from "./meshRecords"
import { isNativeKeeperRoute } from "./nativeKeeperRoute"
import { peerStore, type WorkspaceMeshCredential, type WorkspacePeerRecord } from "./peerStore"
import type { DuplexStream, SyncConnection, SyncNode } from "./transport"
import { openBrowserWorkspaceEngine } from "./browserWorkspaceEngine"
import type { WorkspaceSetStore } from "./workspaceSet"

type Options = {
  blob: WorkspaceSetStore["blob"]
  getProfile(): Promise<LocalProfile>
  revokedWorkspaceIds(credentials: WorkspaceMeshCredential[], profile: LocalProfile): Promise<string[]>
  report(error: unknown): void
}

export type WorkspacePeerRoute = {
  node: SyncNode
  credential: WorkspaceMeshCredential
  profile: LocalProfile
  peer: WorkspaceMemberBundle
  peers(): Promise<WorkspacePeerRecord[]>
  dialBrowserPeer?(route: WorkspacePeerRecord): ReturnType<SyncNode["dial"]>
  recordBrowserPeerFailure?(route: WorkspacePeerRecord): void
  ensureCurrent(): void
}

const capabilities = ["iroh-gossip-v1", "automerge-sync-v1", "device-revocation-v1"]

/** Journal sends use one request and one durable acknowledgement per connection. */
async function openJournalStream(dial: SyncNode["dial"], endpoint: string, ensureCurrent: () => void, done: () => void,
  recordBrowserFailure?: () => void): Promise<DuplexStream> {
  const connection = meshNetworkConnection(await dial(endpoint), meshIngressBudgetProfile())
  const close = () => connection.close().catch(() => undefined).finally(done)
  const transfer = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { return await operation() }
    catch (error) {
      if (connection.transport === "webrtc" && isMeshNetworkFailure(error)) recordBrowserFailure?.()
      throw error
    }
  }
  try {
    ensureCurrent()
    if (connection.remoteEndpointId !== endpoint) throw new Error("Workspace peer endpoint mismatch")
    const stream = await transfer(() => connection.openStream())
    ensureCurrent()
    return {
      ...stream,
      send: bytes => transfer(() => stream.send(bytes)),
      closeSend: () => transfer(() => stream.closeSend()),
      async readRaw(...args) {
        try { return await transfer(() => stream.readRaw!(...args)) }
        finally { void close() }
      },
      async reset() {
        try { await stream.reset?.() }
        finally { void close() }
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

export class WorkspacePeerHost {
  private readonly journalSends = new Map<string, Promise<void>>()
  private readonly attachments = new Map<string, Promise<void>>()
  private readonly copies = new Map<string, {
    runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>
    refreshRoutes(): Promise<void>
    publish(): Promise<void>
    stop(): void
  }>()

  constructor(private readonly options: Options) {}

  async attach(route: WorkspacePeerRoute): Promise<void> {
    const workspace = route.credential.workspaceId
    const previous = this.attachments.get(workspace)
    const attached = Promise.resolve(previous).catch(() => undefined).then(() => this.attachRuntime(route))
    this.attachments.set(workspace, attached)
    try { await attached }
    finally { if (this.attachments.get(workspace) === attached) this.attachments.delete(workspace) }
  }

  private async attachRuntime({ node, credential, profile, peer, peers, dialBrowserPeer, recordBrowserPeerFailure,
    ensureCurrent }: WorkspacePeerRoute): Promise<void> {
    ensureCurrent()
    const workspace = credential.workspaceId
    let active = true
    const assertActive = () => {
      ensureCurrent()
      if (!active) throw new Error("Workspace peer transport changed")
    }
    const handshake = { workspaceId: workspace, peer, capabilities }
    const { blob, report } = this.options
    const findRoute = async (endpoint: string) => {
      const route = (await peers()).find(candidate => candidate.endpoint === endpoint)
      assertActive()
      return route
    }
    const runtime = await openBrowserWorkspaceEngine({
      workspace, profile, genesisOwner: credential.genesisOwnerPersonId ?? credential.ownerPersonId,
      assertActive, handshake: () => handshake,
      connect: async endpoint => ({
        remoteEndpointId: endpoint,
        openStream: async () => {
          const route = await findRoute(endpoint)
          if (route && isNativeKeeperRoute(route)) {
            return this.openJournalPeer(endpoint, remote => (node.dialRelay ?? node.dial).call(node, remote), assertActive)
          }
          const dial = route && dialBrowserPeer ? () => dialBrowserPeer(route) : (remote: string) => node.dial(remote)
          return this.openJournalPeer(endpoint, dial, assertActive, route && (() => recordBrowserPeerFailure?.(route)))
        },
        async acceptStream() { throw new Error("A journal sender cannot accept streams") },
        async close() {},
      }),
      peerBlobs: blob ? {
        proofs: { decodeWorkspaceBlobProof, encodeWorkspaceBlobProof, prepareWorkspaceBlobOutboard },
        connect: async endpoint => {
          const route = await findRoute(endpoint)
          const keeper = route && isNativeKeeperRoute(route)
          const dial = keeper ? node.dialRelay ?? node.dial
            : typeof globalThis.RTCPeerConnection === "function" ? node.dialWebRtc : undefined
          if (!dial) throw new Error("Direct attachment transport is unavailable")
          return meshNetworkConnection(await dial.call(node, endpoint), meshIngressBudgetProfile())
        },
        resolve: id => blob.resolve(workspace, id),
        signing: descriptor => blobRequestSigning(profile, workspace, descriptor.blobId, async () => {
          assertActive()
          const authority = await this.readAttachmentAuthority(workspace, descriptor)
          assertActive()
          return JSON.stringify([authority.identity, authority.credential])
        }),
      } : undefined,
      notify: () => {
        void import("../statePersistence").then(({ reconcile }) => reconcile(defaultStorage, true, workspace)).catch(report)
      },
      onError: error => {
        meshTrace("workspace.journal.peer.failed", { workspaceId: workspace,
          reason: error instanceof Error ? error.message : String(error) }, "warn")
        report(error)
      },
    })
    if (!runtime) return
    assertActive()
    this.copies.get(workspace)?.stop()
    const advertised = new Map<string, string>()
    const refreshRoutes = async () => {
      for (const route of await peers()) {
        assertActive()
        if (route.deviceId === profile.device.deviceId || !route.advertisement) continue
        const signature = (route.advertisement as WorkspaceMemberBundle).advertisement.signature
        if (advertised.get(route.endpoint) === signature) continue
        try {
          await runtime.dispatch({ type: "peerRoute", endpoint: route.endpoint,
            handshake: { workspaceId: workspace, peer: route.advertisement, capabilities } })
          advertised.set(route.endpoint, signature)
        } catch (error) { report(error) }
      }
    }
    this.copies.set(workspace, { runtime, refreshRoutes, async publish() {
      await refreshRoutes()
      await runtime.dispatch({ type: "tickPeers" })
    }, stop: () => { active = false; runtime.stop() } })
    await refreshRoutes().catch(report)
    assertActive()
    runtime.start()
  }

  private async openJournalPeer(endpoint: string, dial: SyncNode["dial"], ensureCurrent: () => void, recordBrowserFailure?: () => void) {
    while (this.journalSends.has(endpoint)) await this.journalSends.get(endpoint)
    ensureCurrent()
    const { promise, resolve } = Promise.withResolvers<void>()
    this.journalSends.set(endpoint, promise)
    const done = () => {
      if (this.journalSends.get(endpoint) === promise) this.journalSends.delete(endpoint)
      resolve()
    }
    try { return await openJournalStream(dial, endpoint, ensureCurrent, done, recordBrowserFailure) }
    catch (error) { done(); throw error }
  }

  async accept(connection: SyncConnection, signal: AbortSignal | undefined,
    control: (first: { stream: DuplexStream; frame: Uint8Array }) => Promise<void>): Promise<void> {
    const first = await readWorkspacePeerOrPairing(connection)
    if (!first.workspacePeer) return control(first)
    const find = (workspace: string) => this.copies.get(workspace)?.runtime
    await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, find, first)
    while (!signal?.aborted) await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, find)
  }

  has(workspace: string): boolean { return this.copies.has(workspace) }

  async publish(workspace?: string): Promise<void> {
    if (workspace) await this.copies.get(workspace)?.publish()
    else await Promise.all([...this.copies.values()].map(copy => copy.publish()))
  }

  async flushPeer(workspace: string, endpoint: string): Promise<void> {
    const copy = this.copies.get(workspace)
    if (!copy || !endpoint) throw new Error("Workspace journal route is unavailable")
    await copy.refreshRoutes()
    await copy.runtime.flushPeer(endpoint)
  }

  stop(): void {
    for (const copy of this.copies.values()) copy.stop()
    this.copies.clear()
  }

  async fetchBlob(workspace: string, input: BlobDescriptor): Promise<Uint8Array | undefined> {
    const runtime = this.copies.get(workspace)?.runtime
    if (!runtime) return
    const descriptor = structuredClone(input)
    const authority = await this.readAttachmentAuthority(workspace, descriptor)
    const assertCurrent = () => {
      if (this.copies.get(workspace)?.runtime !== runtime) throw new Error("Workspace transport changed")
    }
    const guard = async () => {
      assertCurrent()
      const current = await this.readAttachmentAuthority(workspace, descriptor)
      assertCurrent()
      if (current.identity !== authority.identity || current.credential !== authority.credential) {
        throw new Error("Workspace attachment authority changed")
      }
    }
    const [{ cacheAttachmentStream, fitsAttachmentCache }, { collectAttachmentBytes, readStoredAttachment }] = await Promise.all([
      import("../attachmentBlobStore"), import("../attachments"),
    ])
    const source = runtime.readPeerBlobRange(descriptor, 0, descriptor.size, guard)
    let bytes: Uint8Array | undefined
    if (fitsAttachmentCache(descriptor.size)) {
      await cacheAttachmentStream(descriptor, source, { ensureCurrent: assertCurrent })
      bytes = await readStoredAttachment(descriptor)
    } else bytes = await collectAttachmentBytes(descriptor, source)
    await guard()
    return bytes
  }

  async persistBlob(workspace: string, descriptor: BlobDescriptor, ensureCurrent: () => Promise<void>, sourceEndpoint: string): Promise<void> {
    const copy = this.copies.get(workspace)
    if (!copy) throw new Error("Workspace attachment route is unavailable")
    const { readStoredAttachmentStream, writeStoredAttachmentStream } = await import("../attachments")
    await ensureCurrent()
    if (await readStoredAttachmentStream(descriptor)) return
    await copy.refreshRoutes()
    const assertActive = () => {
      if (this.copies.get(workspace) !== copy) throw new Error("Workspace transport changed")
    }
    const source = copy.runtime.readPeerBlobRange(descriptor, 0, descriptor.size, async () => {
      assertActive()
      await ensureCurrent()
    }, sourceEndpoint)
    await writeStoredAttachmentStream(descriptor, source, assertActive)
    await ensureCurrent()
  }

  private readAttachmentAuthority(workspaceId: string, descriptor: BlobDescriptor) {
    const { getProfile, blob, revokedWorkspaceIds } = this.options
    return readDurableMeshTransferAuthority({ workspaceId, descriptor, getProfile, store: peerStore, blob, revokedWorkspaceIds })
  }
}
