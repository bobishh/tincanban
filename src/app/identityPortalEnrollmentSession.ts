import { createIdentityAuthorityView, createIdentityProfileRecovery } from "@meta-uber/mesh-identity"
import { createBrowserIdentityEnrollmentHost, serveIdentityProfileSync,
  syncProfileState, type PendingIdentityEnrollment } from "@meta-uber/mesh-runtime"
import { defaultProofStore, certHashDefault } from "../domain/proofs"
import type { LocalProfile } from "../domain/identity"
import { verifyStoredIdentityProfile } from "../domain/localSigningContext"
import { WorkspaceIdentityStorage } from "../storage"
import { createIdentityEnrollmentProfileStore } from "./identity/identityEnrollmentProfile"
import { compareAndSwapLocal } from "../localDb"
import { identityEnrollmentPrefix } from "./identityEnrollmentReceipt"
import { mergeIdentityAuthorityView } from "./identity/identityAuthorityStore"
import { rootIdentityProfileState } from "../domain/identityProfileRoot"

export type IdentityEnrollmentRequest = PendingIdentityEnrollment["request"]["payload"]

export type IdentityEnrollmentOptions = {
  profile: LocalProfile
  portalOrigin: string
  signal?: AbortSignal
  onInvite(inviteUrl: string): void
  onRequest(request: IdentityEnrollmentRequest): Promise<"approve" | "reject">
  onStatus(message: string): void
}

export async function runIdentityEnrollment(options: IdentityEnrollmentOptions & {
  relayUrls?: string[]
  ensureCurrent?: () => void
}): Promise<void> {
  if (typeof window !== "undefined") throw new Error("Identity enrollment requires a worker")
  if (!options.profile.privateKeys.identityPrivateKey) throw new Error("This device cannot create a portable Identity profile")
  const checkActive = () => {
    options.signal?.throwIfAborted()
    options.ensureCurrent?.()
  }
  const currentProfile = async () => {
    checkActive()
    const profile = await verifyStoredIdentityProfile(options.profile)
    checkActive()
    return profile
  }
  await currentProfile()
  const certificates = await trustedCertificates(options.profile)
  const host = await createBrowserIdentityEnrollmentHost({ profile: options.profile, certificates,
    transportSeed: crypto.getRandomValues(new Uint8Array(32)), origin: options.portalOrigin, relayUrls: options.relayUrls, signal: options.signal })
  try {
    options.onInvite(host.inviteUrl)
    options.onStatus("Waiting for the Identity portal to connect…")
    const pending = await host.waitForEnrollment(options.signal)
    const request = pending.request.payload
    if (request.personId !== options.profile.identity.personId) {
      await pending.reject()
      throw new Error("The device request belongs to a different Identity")
    }
    options.onStatus("Verified device request is ready for your review.")
    const decision = await options.onRequest(request)
    if (decision !== "approve") {
      await pending.reject()
      throw new Error("Device request declined")
    }
    await approveIdentityDevice({ ...options, certificates, pending, currentProfile, checkActive })
  } finally { await host.close() }
}

async function approveIdentityDevice(options: {
  profile: LocalProfile
  certificates: Awaited<ReturnType<typeof trustedCertificates>>
  pending: PendingIdentityEnrollment
  signal?: AbortSignal
  onStatus(message: string): void
  currentProfile(): ReturnType<typeof verifyStoredIdentityProfile>
  checkActive(): void
}): Promise<void> {
  const storage = new WorkspaceIdentityStorage(options.profile.identity.personId)
  const ensureCurrent = async () => { await options.currentProfile() }
  await ensureCurrent()
  const root = await storage.loadPersonalRoot()
  if (!root || root.identity.personId !== options.profile.identity.personId) throw new Error("Personal Identity root is unavailable")
  await ensureCurrent()
  options.onStatus("Preparing full Identity recovery package…")
  const recovery = await createIdentityProfileRecovery(options.profile, {
    displayName: root.identity.displayName,
    avatarData: root.photo?.avatarData ?? null,
    ...(root.profileState ? { profileState: root.profileState } : {}),
  }, "better", options.certificates)
  let enrolledCertificates = options.certificates
  options.onStatus("Recovery package prepared. Sending the approved device response…")
  const approval = await options.pending.approve({ fullRecoveryConsent: true, recovery, ensureCurrent,
    persist: async (_identity, certificates) => {
      options.onStatus("New device acknowledged. Saving its trusted certificate…")
      await persistCertificates(certificates)
      const incoming = await createIdentityAuthorityView(options.profile.identity,
        { certificates, revocations: [] }, await rootIdentityProfileState(root))
      const authority = await mergeIdentityAuthorityView(incoming, options.checkActive, await options.currentProfile())
      enrolledCertificates = authority.certificates
    } })
  await ensureCurrent()
  options.onStatus("Saving signed Identity profile on the new device…")
  await syncNewPeer(options.profile, storage, enrolledCertificates, approval.connection, approval.remoteRoute,
    options.pending.request.payload.deviceId, options.signal)
  const receipt = JSON.stringify({
    personId: options.profile.identity.personId,
    deviceId: options.profile.device.deviceId,
    certificateHash: await certHashDefault(options.profile.certificate),
    completedAt: new Date().toISOString(),
  })
  if (!await compareAndSwapLocal({
    conditions: [await options.currentProfile()],
    writes: [{ key: `${identityEnrollmentPrefix}${options.profile.identity.personId}`, value: receipt }],
  }, options.checkActive)) throw new Error("Local Identity changed during enrollment")
}

async function syncNewPeer(profile: LocalProfile, storage: WorkspaceIdentityStorage, certificates: Awaited<ReturnType<typeof trustedCertificates>>,
  connection: Parameters<typeof serveIdentityProfileSync>[0]["connection"], route: Parameters<typeof syncProfileState>[0]["route"],
  remoteDeviceId: string, signal?: AbortSignal): Promise<void> {
  const store = createIdentityEnrollmentProfileStore(profile, storage)
  const serving = serveIdentityProfileSync({ profile, certificates, connection, remoteDeviceId,
    current: store.current, commit: store.commit })
  const closed = serving.done.catch(() => undefined)
  try {
    await syncProfileState({ profile, certificates, connection, route, targetDeviceId: remoteDeviceId,
      current: store.current, commit: store.commit, signal })
  } finally {
    await serving.close()
    await closed
  }
}

async function trustedCertificates(profile: LocalProfile) {
  const byDevice = new Map<string, NonNullable<Awaited<ReturnType<typeof defaultProofStore.listCertificates>>[number]>>()
  for (const certificate of [profile.certificate, ...await defaultProofStore.listCertificates()]) {
    if (certificate.payload.personId === profile.identity.personId) byDevice.set(certificate.payload.deviceId, certificate)
  }
  return [...byDevice.values()]
}

async function persistCertificates(certificates: readonly NonNullable<Awaited<ReturnType<typeof defaultProofStore.listCertificates>>[number]>[]) {
  for (const certificate of certificates) await defaultProofStore.putCertificate(await certHashDefault(certificate), certificate)
}
