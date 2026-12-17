import { describe, expect, it, vi } from "vitest"
import { encodePairingFrame } from "@meta-uber/mesh-pairing"
import { MeshNetworkError } from "@meta-uber/mesh-transport"
import { awaitEnrollmentHandoffConfirmation,
  sendEnrollmentHandoffConfirmation } from "./enrollmentAcknowledgement"

function stream(read: () => Promise<Uint8Array>) {
  return { read: vi.fn(read), send: vi.fn(async () => undefined), closeSend: vi.fn(async () => undefined), reset: vi.fn(async () => undefined) }
}

describe("enrollment handoff confirmation", () => {
  const secret = "enrollment-secret"

  it("releases a broken pairing connection after the guest is already enrolled", async () => {
    const connection = { openStream: vi.fn().mockRejectedValue(new MeshNetworkError("Pairing connection closed")),
      acceptStream: vi.fn(), close: vi.fn(async () => {}) }

    await expect(sendEnrollmentHandoffConfirmation(connection, secret)).resolves.toBeUndefined()
    expect(connection.close).toHaveBeenCalledOnce()
  })

  it("rejects a received confirmation for a different enrollment", async () => {
    const connection = { acceptStream: async () => stream(async () =>
      encodePairingFrame("mesh-handoff-confirmed", "other-secret", new Uint8Array())),
    openStream: vi.fn(), close: vi.fn() }

    await expect(awaitEnrollmentHandoffConfirmation(connection, secret)).rejects.toThrow("Pairing authorization failed")
  })
})
