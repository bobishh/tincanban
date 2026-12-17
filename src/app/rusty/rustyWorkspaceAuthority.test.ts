import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { peerStore } from "../peer/peerStore"
import type { BlindReplicaConfig } from "../../product-replica/config"
import { ensureOwnedRustyWorkspaceAuthority } from "./workspaceSyncAccess"
import { bootstrapIdentity, signEnvelope } from "../../domain/identity"
import * as rustyTransport from "./rustyIdentityTransport"

beforeEach(() => vi.stubGlobal("navigator", { ...navigator, locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
  typeof options === "function" ? (options as () => Promise<unknown>)() : callback?.() } }))
afterEach(() => vi.unstubAllGlobals())

it("Given a retained owner record without signed scope evidence, when restoring from Rusty, then fetch and verify authority instead of treating the incomplete record as ready", async () => {
  const profile = await bootstrapIdentity("Owner")
  const workspaceId = crypto.randomUUID()
  const genesis = await signEnvelope(profile.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: workspaceId, creator: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      certificates: [profile.certificate] }, controlEpoch: 1 }, profile.device.deviceId)
  const snapshot = { genesis, grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  await peerStore.putWorkspaceAuthority({ version: 1, workspaceId, ownerPersonId: profile.identity.personId,
    ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate], epoch: 1,
    updatedAt: new Date().toISOString(), catalog: { revocations: [] } })
  const fetch = vi.spyOn(rustyTransport, "readRustyOwnerWorkspaceScopeAuthority").mockResolvedValue({ snapshot } as never)
  try {
    const restored = await ensureOwnedRustyWorkspaceAuthority({ workspaceId } as BlindReplicaConfig, profile, () => {})
    expect(fetch).toHaveBeenCalledOnce()
    expect(restored?.scopeAuthoritySnapshot?.genesis).toEqual(genesis)
    expect((await peerStore.getWorkspaceAuthority(workspaceId))?.scopeAuthoritySnapshot?.genesis).toEqual(genesis)
    await ensureOwnedRustyWorkspaceAuthority({ workspaceId } as BlindReplicaConfig, profile, () => {})
    expect(fetch).toHaveBeenCalledOnce()
  } finally { fetch.mockRestore() }
})
