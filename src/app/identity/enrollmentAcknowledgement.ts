import { decodePairingFrame, encodePairingFrame } from "@meta-uber/mesh-pairing"
import { MeshNetworkError, meshNetworkIO } from "@meta-uber/mesh-transport"
import { sha256Base64Url } from "../../domain/identity"
import { meshTrace } from "../../diagnostics/meshTrace"
import type { SyncConnection, DuplexStream } from "../peer/transport"

export async function rejectEnrollment(stream: DuplexStream, secret: string) {
  const error = new TextEncoder().encode(JSON.stringify({ error: "Device enrollment was declined or cancelled." }))
  await stream.send(encodePairingFrame("enroll-approved", secret, error))
  await stream.closeSend()
}

export async function awaitEnrollmentDeclineAcknowledgement(connection: SyncConnection, secret: string) {
  const acknowledgement = await connection.acceptStream()
  decodePairingFrame(await acknowledgement.read(), "enroll-ack", secret)
  await acknowledgement.closeSend()
}

export async function acknowledgeEnrollmentDecline(connection: SyncConnection, secret: string) {
  const acknowledgement = await connection.openStream()
  await acknowledgement.send(encodePairingFrame("enroll-ack", secret, new Uint8Array()))
  await acknowledgement.closeSend()
}

/** Durable enrollment is already acknowledged when the guest starts listening. */
export async function sendEnrollmentHandoffConfirmation(connection: SyncConnection, secret: string) {
  try {
    const confirmation = await connection.openStream()
    await confirmation.send(encodePairingFrame("mesh-handoff-confirmed", secret, new Uint8Array()))
    await confirmation.closeSend()
  } catch (error) {
    if (!(error instanceof MeshNetworkError)) throw error
    meshTrace("enrollment.handoff.confirmation-unavailable", { side: "guest", reason: error.message }, "warn")
    await connection.close().catch(() => undefined)
  }
}

export async function awaitEnrollmentHandoffConfirmation(connection: SyncConnection, secret: string) {
  try {
    const confirmation = await meshNetworkIO(connection.acceptStream())
    decodePairingFrame(await meshNetworkIO(confirmation.read()), "mesh-handoff-confirmed", secret)
  } catch (error) {
    if (!(error instanceof MeshNetworkError)) throw error
    meshTrace("enrollment.handoff.confirmation-unavailable", { side: "host", reason: error.message }, "warn")
  }
}

export function enrollmentDecline(bytes: Uint8Array) {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : undefined
  } catch { return undefined }
}

export async function acknowledgeEnrollment(connection: SyncConnection, secret: string, approval: Uint8Array) {
  const ack = await connection.openStream()
  await ack.send(encodePairingFrame("enroll-ack", secret, new TextEncoder().encode(await sha256Base64Url(approval))))
  await ack.closeSend()
  decodePairingFrame(await ack.read(), "enroll-complete", secret)
}

export async function sendEnrollmentRejection(connection: SyncConnection, secret: string, error: unknown) {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    (async () => {
      const stream = await connection.openStream()
      const reason = error instanceof Error ? error.message : String(error)
      await stream.send(encodePairingFrame("enroll-rejected", secret, new TextEncoder().encode(JSON.stringify({ reason }))))
      await stream.closeSend()
      decodePairingFrame(await stream.read(), "enroll-rejected-ack", secret)
    })(),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Enrollment rejection was not acknowledged")), 12_000) }),
  ]).finally(() => clearTimeout(timer))
}

export function enrollmentRejection(bytes: Uint8Array) {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { reason?: unknown }
    return typeof value.reason === "string" ? value.reason : "the recipient could not validate the workspace"
  } catch { return "the recipient could not validate the workspace" }
}
