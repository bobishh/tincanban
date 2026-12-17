import { canonicalizeJson, verifyEnvelope, type LocalProfile, type SignedEnvelope } from "../../domain/identity"
import { resolveLocalSigningContext } from "../../domain/localSigningContext"
import { signingEvidence, signWithContext } from "../../domain/signingContext"
import type { DeviceCertificate } from "../../domain/model"
import type { WorkspacePayloadPeer, SendWorkspacePayload } from "@meta-uber/mesh-workspace"
import { verifyDeviceChain } from "../peer/meshRecords"
import { assertIdentityDevicePrivateExchangeAllowed } from "./identityDevicePrivateExchange"
import { readIdentityStateRevision } from "../../identityStateRevision"
import { readReplicaPreferences, receiveReplicaPreferences, withIdentityDevicePreferences } from "./identityDevicePreferences"
import { parsePrivateReplicaWire, type PrivateReplicaWire } from "../rusty/privateReplicaPreferences"

type Payload = { kind: "identity-workspace-replica"; version: 1; personId: string; workspaceId: string;
  recipientDeviceId: string; certificates: DeviceCertificate[]; state: PrivateReplicaWire }

/** Only a retained board can carry the full private catalog between verified devices of the same Identity. */
export function createIdentityWorkspaceReplicaPayload(input: { workspaceId: string; profile: LocalProfile; guard: () => Promise<void>; hasWorkspace?: (id: string) => Promise<boolean> }) {
  const { workspaceId, profile, guard } = input
  const scope = (wire: PrivateReplicaWire) => parsePrivateReplicaWire({ ...wire, entries: wire.entries.filter(entry =>
    entry.operations.some(operation => operation.purpose === "workspace" && operation.config &&
      "workspaceId" in operation.config && operation.config.workspaceId === workspaceId && !operation.config.boardAccess && !operation.config.removalPending) &&
    entry.operations.every(operation => operation.purpose === "workspace" && (!operation.config ||
      "workspaceId" in operation.config && operation.config.workspaceId === workspaceId && !operation.config.boardAccess && !operation.config.removalPending))) })
  const authorize = async (peer: WorkspacePayloadPeer, ensureCurrent: () => Promise<void>) => {
    if (peer.person !== profile.identity.personId || !peer.device || peer.device === profile.device.deviceId) throw new Error("Identity device does not match the workspace recipient")
    await guard(); if (ensureCurrent !== guard) await ensureCurrent()
    await assertIdentityDevicePrivateExchangeAllowed(profile, peer.device)
    await guard(); if (ensureCurrent !== guard) await ensureCurrent()
  }
  async function read(peer: WorkspacePayloadPeer): Promise<unknown[]> {
    if (peer.person !== profile.identity.personId || peer.device === profile.device.deviceId) return []
    await authorize(peer, guard)
    if (await input.hasWorkspace?.(workspaceId)) {
      const session = withIdentityDevicePreferences({}, profile, peer.person, peer.device)
      const value = await session.readMesh!(workspaceId) as { identityDevicePreferences?: unknown } | undefined
      await guard()
      return value?.identityDevicePreferences ? [value.identityDevicePreferences] : []
    }
    const state = scope(await readReplicaPreferences(profile.identity.personId))
    if (!state.entries.length) return []
    const context = await resolveLocalSigningContext(profile, "identity-workspace-replica", { personId: profile.identity.personId, workspaceId, recipientDeviceId: peer.device })
    const payload: Payload = { kind: "identity-workspace-replica", version: 1, personId: profile.identity.personId, workspaceId,
      recipientDeviceId: peer.device, certificates: signingEvidence(context).certificates, state }
    const record = await signWithContext(context, payload)
    await authorize(peer, guard)
    if (canonicalizeJson(scope(await readReplicaPreferences(profile.identity.personId))) !== canonicalizeJson(state)) {
      throw new Error("Workspace Rusty binding changed during delivery")
    }
    return [record]
  }
  async function send(peer: WorkspacePayloadPeer, deliver: SendWorkspacePayload) {
    if (peer.person !== profile.identity.personId || peer.device === profile.device.deviceId) return
    const revision = await readIdentityStateRevision()
    for (const payload of await read(peer)) await deliver(payload, async () => {
      await authorize(peer, guard)
      if (await readIdentityStateRevision() !== revision) throw new Error("Identity state changed before delivery")
    })
  }
  async function receive(peer: WorkspacePayloadPeer, value: unknown, ensureCurrent: () => Promise<void>): Promise<boolean> {
    const kind = (value as { payload?: { kind?: unknown } } | null)?.payload?.kind
    if (kind === "identity-device-preferences") {
      await authorize(peer, ensureCurrent)
      if (!await input.hasWorkspace?.(workspaceId)) throw new Error("Identity peer workspace is unavailable")
      const session = withIdentityDevicePreferences({}, profile, peer.person, peer.device, undefined, async () => {
        await guard()
        await ensureCurrent()
      })
      await session.mergeMesh!(workspaceId, { identityDevicePreferences: value })
      return true
    }
    if (kind !== "identity-workspace-replica") return false
    return receiveWorkspace(peer, value as SignedEnvelope<Payload>, ensureCurrent)
  }
  async function receiveWorkspace(peer: WorkspacePayloadPeer, record: SignedEnvelope<Payload>, ensureCurrent: () => Promise<void>) {
    if (new TextEncoder().encode(JSON.stringify(record)).byteLength > 2 * 1024 * 1024 || record.signerKeyId !== peer.device ||
        record.payload.version !== 1 || record.payload.personId !== profile.identity.personId || record.payload.workspaceId !== workspaceId ||
        record.payload.recipientDeviceId !== profile.device.deviceId) throw new Error("Invalid Identity workspace replica binding")
    await authorize(peer, ensureCurrent)
    const publicKey = await verifyDeviceChain({ personId: profile.identity.personId, publicKey: profile.identity.publicKey,
      deviceId: peer.device, certificates: record.payload.certificates })
    if (!await verifyEnvelope(record, publicKey)) throw new Error("Invalid Identity workspace replica signature")
    const state = parsePrivateReplicaWire(record.payload.state)
    if (state.personId !== profile.identity.personId || canonicalizeJson(scope(state)) !== canonicalizeJson(state)) {
      throw new Error("Identity replica binding contains another workspace")
    }
    await authorize(peer, ensureCurrent)
    await receiveReplicaPreferences(profile.identity.personId, state)
    await authorize(peer, ensureCurrent)
    return true
  }
  return { read, receive, send }
}
