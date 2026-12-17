import { verifyEnvelope, type LocalProfile, type SignedEnvelope } from "../../domain/identity"
import type { DeviceCertificate } from "../../domain/model"
import { signingEvidence, signWithContext } from "../../domain/signingContext"
import { resolveLocalSigningContext } from "../../domain/localSigningContext"
import { defaultProofStore } from "../../domain/proofs"
import type { BlindReplicaConfig } from "../../product-replica/config"
import { verifyDeviceChain } from "../peer/meshRecords"
import type { WorkspaceSyncStore } from "../peer/workspaceSyncStore"
import { identityDevicePreferencesChanged as changed } from "./identityDevicePreferenceEvents"
import { parsePrivateReplicaWire, type PrivateReplicaWire } from "../rusty/privateReplicaPreferences"
import { exportPrivateReplicaState, receivePrivateReplicaState, setReplicaPreference } from "../rusty/privateReplicaRepository"
import { createIdentityDeviceTransfer, readIdentityDeviceTransfer, applyIdentityDeviceTransfer } from "./identityDeviceTransfer"
import type { IdentityDeviceState } from "./identityDeviceStateCodec"
import { defaultStorage } from "../../storage"
import { assertIdentityDevicePrivateExchangeAllowed, PrivateIdentityExchangeDeniedError } from "./identityDevicePrivateExchange"

function parseReplicaPreferences(raw: unknown): PrivateReplicaWire {
  if (Array.isArray(raw)) throw new Error("The other device needs an update before private connections can synchronize")
  return parsePrivateReplicaWire(raw)
}

export const readReplicaPreferences = exportPrivateReplicaState

export async function recordReplicaPreference(owner: string, config: BlindReplicaConfig, removed = false, expectedBinding?: string | null) {
  if (await setReplicaPreference(owner, config, removed, expectedBinding)) changed(owner)
}

export async function receiveReplicaPreferences(owner: string, raw: unknown) {
  if (await receivePrivateReplicaState(owner, parseReplicaPreferences(raw))) changed(owner)
}

type PreferencePayload = { kind: "identity-device-preferences"; version: 3; personId: string; state: IdentityDeviceState;
  workspaceId: string; recipientDeviceId: string;
  certificates: DeviceCertificate[] }
export function withIdentityDevicePreferences(store: Pick<WorkspaceSyncStore, "readMesh" | "mergeMesh">, profile: LocalProfile, remotePersonId: string, remoteDeviceId: string,
  isCurrent: () => boolean = () => true, verifyPeer?: () => Promise<void>): Pick<WorkspaceSyncStore, "readMesh" | "mergeMesh"> {
  if (remotePersonId !== profile.identity.personId) return store
  const ensureCurrent = () => { if (!isCurrent()) throw new Error("Device session is no longer authorized") }
  const privateExchangeAllowed = async () => {
    try { await assertIdentityDevicePrivateExchangeAllowed(profile, remoteDeviceId, ensureCurrent); return true }
    catch (error) {
      if (!(error instanceof PrivateIdentityExchangeDeniedError)) throw error
      ensureCurrent()
      return false
    }
  }
  return { ...store,
    readMesh: async id => {
      const signer = { ...profile, identity: structuredClone(profile.identity), device: structuredClone(profile.device),
        certificate: structuredClone(profile.certificate), privateKeys: { ...profile.privateKeys } }
      ensureCurrent()
      if (!await privateExchangeAllowed()) return store.readMesh?.(id)
      const context = await resolveLocalSigningContext(signer, "identity-device-preferences",
        { personId: signer.identity.personId, recipientDeviceId: remoteDeviceId, workspaceId: id }, { ensureCurrent })
      const mesh = await store.readMesh?.(id)
      ensureCurrent()
      const root = await defaultStorage.loadPersonalRoot()
      if (root?.identity.personId !== signer.identity.personId) throw new Error("Complete identity catalog is unavailable for device sync")
      const certificates = (await defaultProofStore.listCertificates()).filter(cert => cert.payload.personId === signer.identity.personId)
      ensureCurrent()
      if (!await privateExchangeAllowed()) return mesh
      const payload: PreferencePayload = { kind: "identity-device-preferences", version: 3, personId: signer.identity.personId,
        recipientDeviceId: remoteDeviceId, workspaceId: id, certificates: signingEvidence(context).certificates,
        state: await createIdentityDeviceTransfer(root, [signer.certificate, ...certificates], undefined, signer) }
      ensureCurrent()
      if (!await privateExchangeAllowed()) return mesh
      const record = await signWithContext(context, payload)
      ensureCurrent()
      if (!await privateExchangeAllowed()) return mesh
      return { ...mesh as object, identityDevicePreferences: record }
    },
    mergeMesh: async (id, raw) => {
      const { identityDevicePreferences, ...mesh } = structuredClone(raw) as Record<string, unknown>
      ensureCurrent()
      if (!identityDevicePreferences) { await store.mergeMesh?.(id, mesh); return }
      const record = identityDevicePreferences as SignedEnvelope<PreferencePayload>
      assertPreferenceRecipient(record, profile, id, remoteDeviceId)
      const publicKey = await verifyDeviceChain({ personId: profile.identity.personId, publicKey: profile.identity.publicKey,
        deviceId: remoteDeviceId, certificates: record.payload.certificates })
      if (!await verifyEnvelope(record, publicKey)) throw new Error("Invalid identity device preferences signature")
      const transfer = await readIdentityDeviceTransfer(record.payload.state, profile.identity.personId)
      ensureCurrent()
      await store.mergeMesh?.(id, mesh)
      ensureCurrent()
      if (!await privateExchangeAllowed()) return
      await verifyPeer?.()
      if (await applyIdentityDeviceTransfer(transfer, ensureCurrent)) changed(profile.identity.personId)
    },
  }
}

function assertPreferenceRecipient(record: SignedEnvelope<PreferencePayload>, profile: LocalProfile, workspaceId: string, remoteDeviceId: string) {
  if (new TextEncoder().encode(JSON.stringify(record)).byteLength > 2 * 1024 * 1024 ||
      record.payload?.kind !== "identity-device-preferences" || record.payload.version !== 3 || record.payload.personId !== profile.identity.personId) {
    throw new Error("The other device needs an update before complete identity state can synchronize")
  }
  if (record.payload.workspaceId !== workspaceId || record.payload.recipientDeviceId !== profile.device.deviceId || record.signerKeyId !== remoteDeviceId) {
    throw new Error("Identity device preferences have a different workspace, signer or recipient")
  }
}
