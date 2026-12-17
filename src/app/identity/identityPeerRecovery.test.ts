import "fake-indexeddb/auto"
import { beforeEach, expect, it, vi } from "vitest"
import { createDeviceEnrollmentInvite, encodePairingFrame, inspectPairingFrame } from "@meta-uber/mesh-pairing"
import { bootstrapIdentity, isCurrentIdentityProfile, resetIdentityStorageForTest } from "../../domain/identity"
import { createPersonalRoot, registerWorkspaceInRoot } from "../../domain/personalRoot"
import { certHashDefault } from "../../domain/proofs"
import { defaultStorage } from "../../storage"
import { saveIdentityPeerRecovery, readIdentityPeerRecovery } from "./identityPeerRecoveryCatalog"
import { IdentityPeerRecovery } from "./identityPeerRecovery"
import { confirmIdentityAuthorityFixture } from "./identityAuthority.testSupport"
import * as routeRecovery from "./identityWorkspaceRouteRecovery"
import * as workspaceParticipants from "../peer/workspaceParticipants"
import * as samePersonWorkspace from "./deviceSyncSamePersonWorkspace"
import type { SyncNode } from "../peer/transport"
import type { WorkspaceSyncStore } from "../peer/workspaceSyncStore"

beforeEach(() => resetIdentityStorageForTest())

async function recoveryFixture(dial = vi.fn<SyncNode["dial"]>(async () => { throw new Error("Peer offline") }),
  hasWorkspace: (id: string) => Promise<boolean> = async () => false,
  options: Partial<ConstructorParameters<typeof IdentityPeerRecovery>[0]> = {}) {
  const profile = await bootstrapIdentity()
  const root = createPersonalRoot(profile, await certHashDefault(profile.certificate))
  registerWorkspaceInRoot(root, "board", "board", "genesis")
  await defaultStorage.savePersonalRoot(root)
  const invite = createDeviceEnrollmentInvite("remote", "secret", { ...profile,
    device: { ...profile.device, deviceId: "other-approved-device" } })
  await saveIdentityPeerRecovery(profile.identity.personId, [{ workspaceId: "board", invite }])
  let finishAccept: (value: undefined) => void = () => {}
  const node = { endpointId: "local", dial,
    accept: async () => ({ accept: () => new Promise<undefined>(resolve => { finishAccept = resolve }),
      close: async () => { finishAccept(undefined) } }), close: vi.fn(async () => {}) } as unknown as SyncNode
  const start = vi.fn(async () => node)
  const recovery = new IdentityPeerRecovery({ transport: { start },
    store: { hasWorkspace } as unknown as WorkspaceSyncStore,
    getProfile: async () => profile, workspaces: () => [], changed: vi.fn(), ...options })
  return { profile, root, invite, dial, recovery, start }
}

it("Given the current document is already retained, when board loading recovers peers, then it does not dial a same-person history transfer", async () => {
  const hasWorkspace = vi.fn(async () => true)
  const dial = vi.fn(async () => { throw new Error("Peer should stay idle") })
  const { recovery } = await recoveryFixture(dial, hasWorkspace)
  try {
    await recovery.recover(["board"])
    expect(hasWorkspace).toHaveBeenCalledWith("board")
    expect(dial).not.toHaveBeenCalled()
  } finally { await recovery.close() }
})

it("Given a retained P2P source is unreachable, when the user retries loading boards, then retry the same source without losing its catalog reference", async () => {
  const { profile, root, invite, dial, recovery } = await recoveryFixture()
  try {
    await recovery.recover(["board"])
    expect(dial).toHaveBeenCalledTimes(1)
    await recovery.recover(["board"])
    expect(dial).toHaveBeenCalledTimes(2)
    expect((await defaultStorage.loadPersonalRoot())?.workspaces.board).toEqual(root.workspaces.board)
    expect(await readIdentityPeerRecovery(profile.identity.personId)).toEqual([{ workspaceId: "board", invite }])
  } finally { await recovery.close() }
})

it("Given an approved peer closes the stream before replying, when recovery is retried, then forward only a complete approval to board admission", async () => {
  const approval = Uint8Array.of(1, 2, 3)
  const read = vi.fn<() => Promise<Uint8Array>>().mockResolvedValueOnce(new Uint8Array())
    .mockResolvedValueOnce(encodePairingFrame("enroll-approved", "secret", approval))
  const send = vi.fn<(bytes: Uint8Array) => Promise<void>>(async () => {})
  const connection = {
    openStream: async () => ({ send, read, readPairingFrame: read, closeSend: async () => {} }),
    acceptStream: vi.fn(), close: vi.fn(async () => {}),
  }
  const dial = vi.fn<SyncNode["dial"]>(async () => ({ ...connection }))
  const changed = vi.fn()
  const workspace = { endpoint: () => undefined, start: vi.fn(async () => {}) }
  const { profile, root, invite, recovery } = await recoveryFixture(dial, undefined, { changed, workspace })
  await confirmIdentityAuthorityFixture(root, [profile.certificate])
  const admit = vi.spyOn(samePersonWorkspace, "receiveApprovedIdentityWorkspace")
    .mockImplementation(async ({ received }) => {
      await received?.("board")
      return "board"
    })
  try {
    await recovery.recover(["board"])
    expect(admit).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(workspace.start).not.toHaveBeenCalled()
    expect(await readIdentityPeerRecovery(profile.identity.personId)).toEqual([{ workspaceId: "board", invite }])

    await recovery.recover(["board"])
    expect(dial.mock.calls).toEqual([["remote"], ["remote"]])
    expect(send.mock.calls.map(([frame]) => inspectPairingFrame(frame).type)).toEqual(["enroll-request", "enroll-request"])
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invite, bytes: approval, expectedWorkspaceId: "board" }))
    expect(isCurrentIdentityProfile(admit.mock.calls[0]![0].profile)).toBe(true)
    expect(changed).toHaveBeenCalledOnce()
    expect(workspace.start).toHaveBeenCalledOnce()
    expect(connection.close).toHaveBeenCalledTimes(2)
  } finally {
    admit.mockRestore()
    await recovery.close()
  }
})

it("Given peer history recovery is waiting on an offline device, when saved routes are requested, then restore routes without waiting for that network attempt", async () => {
  let rejectDial!: (error: Error) => void
  const dial = vi.fn(() => new Promise<never>((_, reject) => { rejectDial = reject }))
  const { recovery } = await recoveryFixture(dial)
  const history = recovery.recover(["board"])
  await vi.waitFor(() => expect(dial).toHaveBeenCalledOnce())
  let completed = false
  const routes = recovery.recover(["board"], { routesOnly: true }).then(() => { completed = true })
  try {
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 200 })
    expect(dial).toHaveBeenCalledOnce()
  } finally {
    rejectDial(new Error("Peer offline"))
    await Promise.all([history, routes])
    await recovery.close()
  }
})

it("Given the peer listener is still starting, when loading a shared board, then report its local routes before waiting for that listener", async () => {
  const { recovery, start } = await recoveryFixture()
  const started = Promise.withResolvers<void>()
  const network = Promise.withResolvers<SyncNode>()
  start.mockImplementationOnce(() => { started.resolve(); return network.promise })
  const routesChecked = vi.fn()
  const load = recovery.recover(["board"], { routesChecked })
  try {
    await started.promise
    expect(routesChecked).toHaveBeenCalledWith("board")
  } finally {
    network.reject(new Error("Peer listener unavailable"))
    await load.catch(() => {})
    await recovery.close()
  }
})

it("Given peer recovery is already in flight, when another recovery request joins it, then reuse its failed attempt instead of immediately redialing the same offline source", async () => {
  let rejectDial!: (error: Error) => void
  const dial = vi.fn(async () => { throw new Error("Peer offline") })
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { rejectDial = reject }))
  const { recovery } = await recoveryFixture(dial)
  const first = recovery.recover(["board"])
  await vi.waitFor(() => expect(dial).toHaveBeenCalledOnce())
  const second = recovery.recover(["board"])
  await recovery.start()
  rejectDial(new Error("Peer offline"))
  try {
    await Promise.all([first, second])
    expect(dial).toHaveBeenCalledOnce()
  } finally { await recovery.close() }
})

it("Given an imported editor board and a saved peer address without Rusty, when recovering its missing copy, then attempt the peer and retain the shared catalog reference", async () => {
  const { root, dial, recovery } = await recoveryFixture()
  registerWorkspaceInRoot(root, "board", "board", "import")
  await defaultStorage.savePersonalRoot(root)
  try {
    await recovery.recover(["board"])
    expect(dial).toHaveBeenCalledWith("remote")
    expect((await defaultStorage.loadPersonalRoot())?.workspaces.board).toEqual(root.workspaces.board)
  } finally { await recovery.close() }
})

it("Given an unpaired local Identity, when background recovery starts, then keep optional transport unloaded while explicit recovery can still reach a saved peer without Rusty", async () => {
  const { start, dial, recovery } = await recoveryFixture()
  try {
    await recovery.start()
    expect(start).not.toHaveBeenCalled()
    await recovery.recover(["board"])
    expect(start).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledWith()
    expect(dial).toHaveBeenCalledWith("remote")
  } finally { await recovery.close() }
})

it("Given owner, editor, visitor, unreadable and inaccessible boards, when publishing recovery sources, then advertise every accessible copy without letting one unreadable board block the others", async () => {
  let personId = ""
  const grants = vi.spyOn(workspaceParticipants, "readWorkspaceParticipantGrant").mockImplementation(async id =>
    ["editor", "visitor"].includes(id) ? { payload: { role: id } } as never : undefined)
  const { profile, recovery } = await recoveryFixture(undefined, undefined, {
    workspaces: () => ["own", "editor", "visitor", "broken", "denied"].map(id => ({ id, title: id })),
    workspaceOwner: async id => {
      if (id === "broken") throw new Error("Local copy unavailable")
      return id === "own" ? personId : "another-owner"
    },
  })
  personId = profile.identity.personId
  try {
    await recovery.recover([])
    const sources = await readIdentityPeerRecovery(personId)
    expect(sources.filter(source => source.invite.issuerEndpoint === "local").map(source => source.workspaceId).sort())
      .toEqual(["editor", "own", "visitor"])
    expect(sources.some(source => source.workspaceId === "board" && source.invite.issuerEndpoint === "remote")).toBe(true)
  } finally { await recovery.close(); grants.mockRestore() }
})

it("reads the recovery catalog once and sends only the selected board's signed variants to admission", async () => {
  const { recovery, profile } = await recoveryFixture()
  const envelopes = ["board", "other", "board"].map(workspaceId => ({ workspaceId })) as never[]
  const read = vi.spyOn(routeRecovery, "readIdentityWorkspaceRouteRecovery")
    .mockResolvedValue({ personId: profile.identity.personId, envelopes })
  const admit = vi.spyOn(routeRecovery, "restoreIdentityWorkspaceRoutes").mockResolvedValue()
  const routesChecked = vi.fn()
  try {
    await recovery.recover(["board", "missing"], { routesOnly: true, routesChecked })
    expect(read).toHaveBeenCalledOnce()
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      workspaceIds: ["board"], envelopes: [envelopes[0], envelopes[2]],
    }))
    expect(routesChecked.mock.calls).toEqual([["missing"], ["board"]])
  } finally { read.mockRestore(); admit.mockRestore(); await recovery.close() }
})
