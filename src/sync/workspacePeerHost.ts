import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import { meshNetworkConnection } from "@meta-uber/mesh-transport"
import { BrowserWorkspaceRuntime, readWorkspacePeerOrPairing } from "@meta-uber/mesh-workspace"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { meshIngressBudgetProfile } from "../iroh"
import { defaultStorage } from "../storage"
import { decodeWorkspaceBlobProof, encodeWorkspaceBlobProof, prepareWorkspaceBlobOutboard } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { blobRequestSigning } from "./blobRequestSigning"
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
  ensureCurrent(): void
}

const capabilities = ["iroh-gossip-v1", "automerge-sync-v1", "device-revocation-v1"]

export class WorkspacePeerHost {
  private readonly copies = new Map<string, {
    runtime: BrowserWorkspaceRuntime<WorkspaceDocumentV2>
    refreshRoutes(): Promise<void>
    publish(): Promise<void>
    stop(): void
  }>()

  constructor(private readonly options: Options) {}

  async attach({ node, credential, profile, peer, peers, ensureCurrent }: WorkspacePeerRoute): Promise<void> {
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
      connect: async endpoint => {
        const route = await findRoute(endpoint)
        const dial = route && isNativeKeeperRoute(route) ? node.dialRelay ?? node.dial : node.dial
        return meshNetworkConnection(await dial.call(node, endpoint), meshIngressBudgetProfile())
      },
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
      onError: report,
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

  async accept(connection: SyncConnection, signal: AbortSignal | undefined,
    control: (first: { stream: DuplexStream; frame: Uint8Array }) => Promise<void>): Promise<void> {
    const first = await readWorkspacePeerOrPairing(connection)
    if (!first.workspacePeer) return control(first)
    const find = (workspace: string) => this.copies.get(workspace)?.runtime
    await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, find, first)
    while (!signal?.aborted) await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, find)
  }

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

  async persistBlob(workspace: string, descriptor: BlobDescriptor, ensureCurrent: () => Promise<void>): Promise<void> {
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
    })
    await writeStoredAttachmentStream(descriptor, source, assertActive)
    await ensureCurrent()
  }

  private readAttachmentAuthority(workspaceId: string, descriptor: BlobDescriptor) {
    const { getProfile, blob, revokedWorkspaceIds } = this.options
    return readDurableMeshTransferAuthority({ workspaceId, descriptor, getProfile, store: peerStore, blob, revokedWorkspaceIds })
  }
}
