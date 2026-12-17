import type { WorkspacePeerBlobAccess, WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import { meshNetworkConnection, meshNetworkIO, type MeshConnection } from "@meta-uber/mesh-transport"
import type { LocalProfile } from "../../domain/identity"
import { prepareWorkspaceBlobOutboard, encodeWorkspaceBlobProof, decodeWorkspaceBlobProof } from "../../vendor/browser-policy/tincanban_browser_policy.js"
import { meshIngressBudgetProfile } from "../../iroh"
import type { SyncNode } from "./transport"
import { blobRequestSigning } from "./blobRequestSigning"

/** Bind authenticated range requests and Bao proofs to the current workspace session. */
export function createWorkspacePeerBlobAccess(profile: LocalProfile, workspaceId: string,
  currentAuthority: () => Promise<string>, connect: (endpoint: string) => Promise<MeshConnection>): WorkspacePeerBlobAccess {
  return {
    proofs: { prepareWorkspaceBlobOutboard, encodeWorkspaceBlobProof, decodeWorkspaceBlobProof },
    connect,
    signing: descriptor => blobRequestSigning(profile, workspaceId, descriptor.blobId, currentAuthority),
  }
}

/** Browser attachments require a direct channel. Native Keepers speak Iroh over the relay. */
export async function connectWorkspaceBlob(node: Pick<SyncNode, "dial" | "dialRelay" | "dialWebRtc">, routes: WorkspaceMemberBundle[], endpoint: string) {
  const advertisement = routes.find(peer => peer.advertisement.payload.endpoint === endpoint)?.advertisement.payload
  const native = advertisement?.endpoint === endpoint && /^mesh-(?:keeper|lighthouse)\//i.test(advertisement.userAgent ?? "")
  const dial = native ? node.dialRelay ?? node.dial : typeof globalThis.RTCPeerConnection === "function" ? node.dialWebRtc : undefined
  if (!dial) throw new Error("Direct attachment transport is unavailable")
  return meshNetworkConnection(await meshNetworkIO(dial.call(node, endpoint)), meshIngressBudgetProfile())
}
