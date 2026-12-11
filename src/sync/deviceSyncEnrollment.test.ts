import { afterEach, describe, expect, it, vi } from "vitest"
import type { DeviceEnrollmentInvitation } from "@meta-uber/mesh-pairing"
import { decodePairingFrame, encodePairingFrame } from "@meta-uber/mesh-pairing"
import { dialEnrollmentPeer, requestDeviceEnrollment, sendEnrollmentRejection, type EnrollmentContext } from "./deviceSyncEnrollment"
import type { SyncConnection, SyncNode } from "./transport"
import { bootstrapIdentity, toBase64Url } from "../domain/identity"
import { defaultStorage } from "../storage"
import * as enrollment from "./enrollment"
import * as workspaceSets from "./workspaceSet"
import * as acknowledgements from "./enrollmentAcknowledgement"
import * as persistentNode from "./persistentNode"
import { meshTraceSnapshot } from "./meshTrace"
import * as telemetry from "./telemetry"

const connection = (): SyncConnection => ({
  openStream: vi.fn(),
  acceptStream: vi.fn(),
  close: vi.fn(async () => undefined),
})

const invitation = {
  issuerEndpoint: "owner-endpoint",
} as DeviceEnrollmentInvitation

it("Given a first workspace copy, when route preparation is busy, then acknowledge the installed copy and hand off to the durable mesh", async () => {
  const profile = await bootstrapIdentity()
  const invite = { ...invitation, invitationId: crypto.randomUUID(), secret: "first-copy-secret" }
  const workspaces = [{ id: "board", title: "Large board" }]
  const meshWorkspaces = [{ workspaceId: "board", ownerPersonId: profile.identity.personId }]
  const offered = new Uint8Array([1, 2, 3])
  const replica = {
    resolveProofs: vi.fn(async () => offered), validate: vi.fn(async () => {}), receive: vi.fn(async () => {}),
    snapshot: vi.fn(),
  }
  const route = Promise.withResolvers<void>()
  const mesh = {
    validateInvitation: vi.fn(async () => new Map()), receiveInvitation: vi.fn(async () => {}),
    ensureOwnerWorkspaces: vi.fn(() => route.promise), waitUntilListening: vi.fn(async () => {}),
  }
  const readApproval = async () => encodePairingFrame("enroll-approved", invite.secret, new Uint8Array())
  const approval = {
    send: vi.fn(async () => {}), closeSend: vi.fn(async () => {}),
    read: readApproval, readPairingFrame: readApproval,
  }
  const pairing = { openStream: async () => approval, acceptStream: vi.fn(), close: vi.fn(async () => {}) }
  const activate = vi.fn(async () => {})
  const handoffNode = vi.fn(async () => {})
  const context = {
    state: { step: { value: "" }, error: { value: "" }, authCode: { value: "" }, replacementPersonId: { value: "" } },
    getProfile: async () => profile, pauseMesh: async () => {}, stopNode: async () => {}, setNode: vi.fn(), handoffNode,
    currentRun: () => 1, nextRun: () => 1, workspaceStore: { activate }, durableMesh: mesh,
  } as unknown as EnrollmentContext
  const spies = [
    vi.spyOn(persistentNode, "startPersistentNode").mockResolvedValue({
      dial: async () => pairing, endpointId: "guest-endpoint",
      accept: vi.fn(), createGossipEngine: vi.fn(), close: vi.fn(async () => {}),
    }),
    vi.spyOn(enrollment, "createEnrollmentRequest").mockResolvedValue(new Uint8Array()),
    vi.spyOn(enrollment, "preflightEnrollment").mockResolvedValue({
      profile, payload: { workspaces, meshWorkspaces, snapshot: toBase64Url(offered), grants: [] },
    } as never),
    vi.spyOn(enrollment, "installEnrollment").mockResolvedValue({
      profile, meshWorkspaces, grants: [], activeWorkspaceId: "board",
    } as never),
    vi.spyOn(workspaceSets, "workspaceSet").mockReturnValue(replica as never),
    vi.spyOn(defaultStorage, "readWorkspaceRevision").mockResolvedValue(undefined),
    vi.spyOn(acknowledgements, "sendEnrollmentHandoffConfirmation").mockResolvedValue(),
  ]
  const acknowledge = vi.spyOn(acknowledgements, "acknowledgeEnrolledWorkspaces").mockResolvedValue()
  const request = requestDeviceEnrollment(context, invite)
  try {
    await vi.waitFor(() => expect(context.state.step.value).toBe("enroll-guest-done"))
    expect(replica.receive).toHaveBeenCalledOnce()
    expect(activate).toHaveBeenCalledWith("board")
    expect(acknowledge).toHaveBeenCalledWith(expect.anything(), replica, invite.secret, offered, expect.any(Function))
    expect(handoffNode).toHaveBeenCalledWith("Enrollment finished")
    expect(mesh.ensureOwnerWorkspaces).not.toHaveBeenCalled()
    expect(replica.snapshot).not.toHaveBeenCalled()
  } finally {
    route.resolve()
    await request
    acknowledge.mockRestore()
    for (const spy of spies) spy.mockRestore()
  }
})

describe("device enrollment dialing", () => {
  afterEach(() => vi.useRealTimers())

  it("Given normal diagnostics without a URL flag, when enrollment dials, then export the exact phase without invitation secrets", async () => {
    const record = vi.spyOn(telemetry, "record").mockImplementation(() => {})
    const node = { dial: vi.fn(async () => connection()), dialRelay: vi.fn() } as unknown as SyncNode
    try {
      await dialEnrollmentPeer({ currentRun: () => 21 } as never, 21, node,
        { ...invitation, secret: "private-invitation-value" })
      expect(record).toHaveBeenCalledWith("enrollment.guest.dial.started", expect.objectContaining({ phase: "guest.dial.started" }), "info", undefined)
      expect(JSON.stringify(record.mock.calls)).not.toContain("private-invitation-value")
    } finally { record.mockRestore() }
  })

  it("closes a late losing direct connection without closing the relay winner", async () => {
    vi.useFakeTimers()
    const directConnection = connection()
    const relayConnection = connection()
    let finishDirect!: (value: SyncConnection) => void
    const node = {
      dial: vi.fn(() => new Promise<SyncConnection>(resolve => { finishDirect = resolve })),
      dialRelay: vi.fn(async () => relayConnection),
    } as unknown as SyncNode
    const pending = dialEnrollmentPeer({ currentRun: () => 1 } as never, 1, node, invitation)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(await pending).toBe(relayConnection)
    finishDirect(directConnection)
    await vi.advanceTimersByTimeAsync(0)

    expect(directConnection.close).toHaveBeenCalledOnce()
    expect(relayConnection.close).not.toHaveBeenCalled()
  })

  it("retries direct after discovery recovers even when relay stays unavailable", async () => {
    const winner = connection()
    const node = {
      dial: vi.fn().mockRejectedValueOnce(new Error("No addressing information available"))
        .mockResolvedValue(winner),
      dialRelay: vi.fn(async () => { throw new Error("relay unavailable") }),
    } as unknown as SyncNode
    const context = { currentRun: () => 8, waitToReconnect: vi.fn(async () => undefined) }

    expect(await dialEnrollmentPeer(context as never, 8, node, invitation)).toBe(winner)
    expect(node.dial).toHaveBeenCalledTimes(2)
    expect(context.waitToReconnect).toHaveBeenCalledTimes(1)
    const failure = meshTraceSnapshot().findLast(event => event.event === "enrollment.guest.dial.failed")
    expect(failure?.reason).toContain("No addressing information available")
    expect(failure?.reason).toContain("relay unavailable")
  })

  it("tries the direct route before falling back to relay", async () => {
    const directConnection = connection()
    const relayConnection = connection()
    const node = {
      dial: vi.fn(async () => directConnection),
      dialRelay: vi.fn(async () => relayConnection),
    } as unknown as SyncNode
    const context = {
      currentRun: () => 7,
      waitToReconnect: vi.fn(async () => undefined),
    }

    const result = await dialEnrollmentPeer(context as never, 7, node, invitation)

    expect(result).toBe(directConnection)
    expect(node.dial).toHaveBeenCalledWith("owner-endpoint")
    expect(node.dialRelay).not.toHaveBeenCalled()
  })

  it("falls back to relay when the direct route cannot connect", async () => {
    const relayConnection = connection()
    const node = {
      dial: vi.fn(async () => { throw new Error("direct route unavailable") }),
      dialRelay: vi.fn(async () => relayConnection),
    } as unknown as SyncNode
    const context = {
      currentRun: () => 3,
      waitToReconnect: vi.fn(async () => undefined),
    }

    const result = await dialEnrollmentPeer(context as never, 3, node, invitation)

    expect(result).toBe(relayConnection)
    expect(node.dial).toHaveBeenCalledWith("owner-endpoint")
    expect(node.dialRelay).toHaveBeenCalledWith("owner-endpoint")
  })
})

describe("enrollment rejection acknowledgement", () => {
  afterEach(() => vi.useRealTimers())

  it("reads the acknowledgement from the same rejection stream", async () => {
    const secret = "rejection-secret"
    const sent: Uint8Array[] = []
    const stream = {
      send: vi.fn(async (frame: Uint8Array) => { sent.push(frame) }),
      closeSend: vi.fn(async () => undefined),
      read: vi.fn(async () => encodePairingFrame("enroll-rejected-ack", secret, new Uint8Array())),
    }
    const peer = { ...connection(), openStream: vi.fn(async () => stream) }

    await expect(sendEnrollmentRejection(peer, secret, new Error("workspace validation failed"))).resolves.toBeUndefined()

    expect(peer.acceptStream).not.toHaveBeenCalled()
    expect(stream.read).toHaveBeenCalledOnce()
    expect(new TextDecoder().decode(decodePairingFrame(sent[0]!, "enroll-rejected", secret))).toContain("workspace validation failed")
  })

  it("times out when the same stream does not acknowledge rejection", async () => {
    vi.useFakeTimers()
    const stream = {
      send: vi.fn(async () => undefined), closeSend: vi.fn(async () => undefined),
      read: vi.fn(() => new Promise<Uint8Array>(() => {})),
    }
    const peer = { ...connection(), openStream: vi.fn(async () => stream) }
    const pending = sendEnrollmentRejection(peer, "rejection-secret", new Error("invalid proof"))

    const rejected = expect(pending).rejects.toThrow("Enrollment rejection was not acknowledged")
    await vi.advanceTimersByTimeAsync(12_000)
    await rejected
    expect(peer.acceptStream).not.toHaveBeenCalled()
  })
})
