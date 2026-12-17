import * as Automerge from "@automerge/automerge"
import { beforeEach, expect, it } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest } from "../../domain/identity"
import { createPersonalRoot } from "../../domain/personalRoot"
import { editIdentityProfileRoot, rootIdentityProfileState } from "../../domain/identityProfileRoot"
import { identityProfileRevision } from "../../domain/identityProfileRevision"
import { identityProfileValue } from "../../domain/identityProfileState"
import { defaultStorage } from "../../storage"
import { createIdentityEnrollmentProfileStore } from "./identityEnrollmentProfile"
import { createDelegatedCertificate, createDeviceRevocation, createIdentityAuthorityView, createIdentityEnrollmentDevice,
  createIdentityRustyServicePinOperation, emptyIdentityProfileState, identityProfileRustyServicePins,
  publicKeyId, verifyIdentityDeviceAuthority } from "@meta-uber/mesh-identity"
import { mergeIdentityAuthorityView } from "./identityAuthorityStore"
import { certHashDefault } from "../../domain/proofs"

async function saveRoot(profile: Awaited<ReturnType<typeof bootstrapIdentity>>, root: ReturnType<typeof createPersonalRoot>) {
  await defaultStorage.savePersonalRoot(root)
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(profile.identity,
    { certificates: [profile.certificate], revocations: [] }, await rootIdentityProfileState(root)))
}

beforeEach(resetIdentityStorageForTest)

it("Given an unchanged signed profile, when the sync adapter reloads it, then reuse the same Automerge history", async () => {
  const profile = await bootstrapIdentity("Original")
  await saveRoot(profile, createPersonalRoot(profile, "certificate"))
  const store = createIdentityEnrollmentProfileStore(profile)

  const first = await store.current()
  const reloadedStore = createIdentityEnrollmentProfileStore(profile)
  const second = await reloadedStore.current()

  expect(Automerge.getHeads(second)).toEqual(Automerge.getHeads(first))

  const expectedRevision = await identityProfileRevision(second.profileState)
  await reloadedStore.commit(second, expectedRevision)
  const afterNoOp = await createIdentityEnrollmentProfileStore(profile).current()
  expect(Automerge.getHeads(afterNoOp)).toEqual(Automerge.getHeads(first))

  const root = await defaultStorage.loadPersonalRoot()
  const updatedRoot = await editIdentityProfileRoot(root!, profile, "name", "Synced name")
  await defaultStorage.savePersonalRoot(updatedRoot)
  const afterSignedChange = await createIdentityEnrollmentProfileStore(profile).current()
  expect(afterSignedChange.profileState.operations).toHaveLength(1)
  expect(Automerge.getHeads(afterSignedChange)).not.toEqual(Automerge.getHeads(afterNoOp))
  const afterReload = await createIdentityEnrollmentProfileStore(profile).current()
  expect(Automerge.getHeads(afterReload)).toEqual(Automerge.getHeads(afterSignedChange))
})

it.each(["current", "commit"] as const)("Given a saved Identity profile and newer learned revocation, when %s reconciles the older profile snapshot, then retain the current authority and its existing profile history", async operation => {
  const owner = await bootstrapIdentity("Revocation owner")
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  await saveRoot(owner, root)
  const store = createIdentityEnrollmentProfileStore(owner), previous = await store.current()
  const device = await createIdentityEnrollmentDevice("Removed device")
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, device.device.deviceId, device.device.publicKey, await certHashDefault(owner.certificate))
  const certificates = [owner.certificate, certificate], profileState = await rootIdentityProfileState(root)
  const authority = await verifyIdentityDeviceAuthority(owner.identity, { certificates, revocations: [] })
  const revocation = await createDeviceRevocation(owner, authority, device.device.deviceId, profileState)
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(owner.identity,
    { certificates, revocations: [revocation] }, profileState))

  if (operation === "commit") await store.commit(previous, await identityProfileRevision(profileState))
  const current = await store.current()

  expect(current.revocations).toEqual([revocation])
  expect(current.certificates).toEqual(expect.arrayContaining(certificates))
  expect(current.profileState).toEqual(previous.profileState)
})

it("Given a manager-signed Rusty service pin, when Tincanban merges and exports profile history, then preserve the pin without projecting it as a user profile field", async () => {
  const profile = await bootstrapIdentity("Pinned service")
  const root = createPersonalRoot(profile, "certificate")
  const servicePublicKey = "A".repeat(43)
  const pin = { origin: "https://rusty.example", serviceId: await publicKeyId(servicePublicKey), servicePublicKey }
  const operation = await createIdentityRustyServicePinOperation(profile,
    emptyIdentityProfileState(profile.identity.personId), pin, [profile.certificate])
  expect(operation).not.toBeNull()
  const state = { ...(await rootIdentityProfileState(root)), operations: [operation!] }
  const pinnedRoot = { ...root, profileState: state }
  await saveRoot(profile, pinnedRoot)

  const document = await createIdentityEnrollmentProfileStore(profile).current()
  expect(identityProfileRustyServicePins(document.profileState)).toEqual([pin])
  expect(document.profileState.operations).toEqual([operation])
  const savedRoot = await defaultStorage.loadPersonalRoot()
  expect(savedRoot?.identity.displayName).toBe("Pinned service")
  expect(await rootIdentityProfileState(savedRoot!)).toEqual(state)
})

it("Given a locally changed signed profile, when a paired replica commits its next operation, then merge through the existing root history", async () => {
  const profile = await bootstrapIdentity("Original")
  const initialRoot = createPersonalRoot(profile, "certificate")
  await saveRoot(profile, initialRoot)
  const store = createIdentityEnrollmentProfileStore(profile)
  const baseDocument = await store.current()
  const root = await editIdentityProfileRoot(initialRoot, profile, "name", "Updated")
  const incomingRoot = await editIdentityProfileRoot(root, profile, "photo", {
    avatarData: null,
    changedAt: "2026-01-01T00:00:00.000Z",
  })
  await saveRoot(profile, root)
  const currentState = await rootIdentityProfileState(root)
  const document = Automerge.change(baseDocument, draft => {
    draft.profileState = incomingRoot.profileState!
  })

  await store.commit(document, await identityProfileRevision(currentState))

  const saved = await defaultStorage.loadPersonalRoot()
  const savedState = await rootIdentityProfileState(saved!)
  expect(savedState.operations).toHaveLength(2)
  expect(identityProfileValue(savedState, "name")).toEqual({ status: "value", values: ["Updated"] })
  expect(identityProfileValue(savedState, "photo")).toMatchObject({ status: "value", values: [{ avatarData: null }] })
  const syncedDocument = await createIdentityEnrollmentProfileStore(profile).current()
  expect(syncedDocument.profileState.operations).toHaveLength(2)
  const syncedHeads = Automerge.getHeads(syncedDocument)
  const reloadedDocument = await createIdentityEnrollmentProfileStore(profile).current()
  expect(Automerge.getHeads(reloadedDocument)).toEqual(syncedHeads)
})

it("Given the personal root changed after sync began, when a stale candidate commits, then preserve the newer root unchanged", async () => {
  const profile = await bootstrapIdentity("Original")
  let root = await editIdentityProfileRoot(createPersonalRoot(profile, "certificate"), profile, "name", "Updated")
  await saveRoot(profile, root)
  const expected = await identityProfileRevision(await rootIdentityProfileState(root))
  const candidate = await editIdentityProfileRoot(root, profile, "photo", {
    avatarData: null,
    changedAt: "2026-01-01T00:00:00.000Z",
  })
  await defaultStorage.updatePersonalRootForIdentity(profile.identity.personId, async current => {
    if (!current) throw new Error("Root disappeared")
    return await editIdentityProfileRoot(current, profile, "name", "Newest")
  })
  const before = await defaultStorage.loadPersonalRoot()
  const store = createIdentityEnrollmentProfileStore(profile)
  const document = Automerge.from({
    kind: "mesh-personal-identity" as const,
    version: 2 as const,
    personId: profile.identity.personId,
    identityPublicKey: profile.identity.publicKey,
    certificates: [profile.certificate],
    revocations: [],
    profileState: candidate.profileState!,
  })

  await expect(store.commit(document, expected)).rejects.toThrow(/profile changed/i)

  expect(await defaultStorage.loadPersonalRoot()).toEqual(before)
  root = before!
  expect(identityProfileValue(await rootIdentityProfileState(root), "name")).toEqual({ status: "value", values: ["Newest"] })
})
