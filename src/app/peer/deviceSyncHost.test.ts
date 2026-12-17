import { beforeEach, describe, expect, it, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createDeviceSyncState } from "./deviceSyncState"
import { resetInvitationStorageForTest } from "./invitations"
import type { SyncNode, SyncTransport } from "./transport"
import { peerStore } from "./peerStore"

const { startPersistentNode } = vi.hoisted(() => ({ startPersistentNode: vi.fn() }))

vi.mock("./persistentNode", () => ({ startPersistentNode }))
vi.mock("./workspaceInvitationHost", () => ({ prepareWorkspaceInvitationHost: vi.fn(async () => ({ credentials: [], routes: [], envelopes: [] })) }))
vi.mock("./workspacePeerAuthorityFence", () => ({ assertPeerAuthorityCurrent: vi.fn(async () => {}) }))

import { generateWorkspaceInvite, type WorkspaceHostContext } from "./deviceSyncHost"

describe("workspace host endpoint identity", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetIdentityStorageForTest()
    resetInvitationStorageForTest()
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  })

  it("Given an owned workspace, when the invitation host restarts, then invites keep the durable instance endpoint", async () => {
    const profile = await bootstrapIdentity("Workspace owner")
    vi.spyOn(peerStore, "getWorkspaceAuthority").mockResolvedValue({ workspaceId: "job-search",
      ownerPersonId: profile.identity.personId, ownerPublicKey: profile.identity.publicKey } as never)
    const endpointId = "durable-instance-endpoint"
    const acceptor = { accept: vi.fn(async () => undefined), close: vi.fn(async () => undefined) }
    const node = {
      endpointId,
      accept: vi.fn(async () => acceptor),
      close: vi.fn(async () => undefined),
    } as unknown as SyncNode
    startPersistentNode.mockResolvedValue(node)
    const transport = { start: vi.fn() } as unknown as SyncTransport
    let run = 0
    const context = (): WorkspaceHostContext => ({
      state: createDeviceSyncState(),
      workspaceStore: { hasWorkspace: vi.fn(async () => true), activate: vi.fn(async () => {}) },
      availableWorkspaces: [{ id: "job-search", title: "Job search" }],
      origin: () => "https://example.test",
      transport,
      getProfile: async () => profile,
      nextRun: () => ++run,
      currentRun: () => run,
      setNode: vi.fn(),
      attachLiveSession: vi.fn(),
      waitForJoinDecision: vi.fn(async () => null),
    })

    const firstContext = context()
    firstContext.state.selectedWorkspaceIds.value = ["job-search"]
    await generateWorkspaceInvite(firstContext)
    const restoredContext = context()
    restoredContext.state.selectedWorkspaceIds.value = ["job-search"]
    expect(restoredContext.state.selectedWorkspaceIds.value).toEqual(["job-search"])
    await generateWorkspaceInvite(restoredContext)

    expect(restoredContext.state.error.value).toBe("")
    expect(new URLSearchParams(new URL(firstContext.state.inviteUrl.value).hash.slice(1)).get("endpoint")).toBe(endpointId)
    expect(startPersistentNode).toHaveBeenCalledTimes(2)
    expect(new URLSearchParams(new URL(restoredContext.state.inviteUrl.value).hash.slice(1)).get("endpoint")).toBe(endpointId)
    expect(transport.start).not.toHaveBeenCalled()
    expect(restoredContext.setNode).toHaveBeenCalledWith(node)
  })
})
