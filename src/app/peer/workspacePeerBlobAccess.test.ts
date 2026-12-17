import { beforeEach, expect, it, vi } from "vitest"
import { createBlobRequest, verifyBlobRequest } from "@meta-uber/mesh-blob"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspacePeerBlobAccess, connectWorkspaceBlob } from "./workspacePeerBlobAccess"

beforeEach(resetIdentityStorageForTest)

it("signs an exact peer attachment request and fences an authority change", async () => {
  const profile = await bootstrapIdentity("Attachment reader")
  const descriptor = { version: 1 as const, blobId: `blake3:${"a".repeat(64)}`, size: 32, name: "file.txt", mediaType: "text/plain" }
  let authority = "current"
  const access = createWorkspacePeerBlobAccess(profile, "board", async () => authority,
    async () => { throw new Error("No connection expected") })
  const signer = await access.signing(descriptor)
  const request = await createBlobRequest(profile, "board", descriptor.blobId, 0, descriptor.size, Date.now(), signer)
  expect(await verifyBlobRequest(request, profile.identity, [profile.certificate], "board")).toEqual(request)
  authority = "revoked"
  await expect(createBlobRequest(profile, "board", descriptor.blobId, 0, descriptor.size, Date.now(), signer)).rejects.toThrow(/changed|stale/i)
})


it("uses direct browser attachment connections while native Keepers can use the relay", async () => {
  const dialWebRtc = vi.fn(async () => { throw new Error("direct dial") })
  const dialRelay = vi.fn(async () => { throw new Error("relay dial") })
  const node = { dialWebRtc, dialRelay, dial: dialRelay }
  const peers = [{ advertisement: { payload: { endpoint: "keeper", userAgent: "mesh-keeper/1" } } }] as never
  try {
    vi.stubGlobal("RTCPeerConnection", undefined)
    await expect(connectWorkspaceBlob(node, peers, "browser")).rejects.toThrow("Direct attachment transport is unavailable")
    expect(dialRelay).not.toHaveBeenCalled()
    await expect(connectWorkspaceBlob(node, peers, "keeper")).rejects.toThrow()
    expect(dialRelay).toHaveBeenCalledExactlyOnceWith("keeper")
    vi.stubGlobal("RTCPeerConnection", class {})
    await expect(connectWorkspaceBlob(node, peers, "browser")).rejects.toThrow()
    expect(dialWebRtc).toHaveBeenCalledExactlyOnceWith("browser")
    expect(dialRelay).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})
