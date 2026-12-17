import { reactive } from "vue"
import { workspaceSyncAccess } from "./workspaceSyncAccess"
import { beforeEach, expect, test, vi } from "vitest"
import { bootstrapIdentity, resetIdentityStorageForTest, sha256Base64Url, signEnvelope } from "../../domain/identity"
import { adoptApprovedApplicationDevice } from "../../domain/identity"
import { BrowserIdentityStore, createDeviceAuthorizationApproval, createDeviceAuthorizationRequest, createIdentityAuthorityView,
  createDeviceRevocation, createRecoverableIdentity, issueDeviceAuthorization, publicKeyId, verifyIdentityDeviceAuthority } from "@meta-uber/mesh-identity"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import * as rustyPrincipalClient from "@meta-uber/mesh-replication/rusty-principal-grant"
import { createPeerAdvertisement, createWorkspaceDeviceRevocation, createWorkspaceRevocation } from "@meta-uber/mesh-workspace"
import { createWorkspaceGrant } from "../../domain/proofs"
import * as rustyTransport from "./rustyIdentityTransport"
import { parseReplicaConfig } from "./blindReplicaConfig"
import { getReplicaConfigurations, setReplicaPreference } from "./privateReplicaRepository"
import * as privateReplicaRepository from "./privateReplicaRepository"
import { assertParticipantStorageAccess, createBoardStorageAccess, receiveBoardStorageAccess, selectBoardStorageAccess } from "./workspaceRustyAccess"
import type { BlindReplicaConfig } from "../../product-replica/config"
import { peerStore, type PeerStore, type WorkspaceMeshCredential } from "../peer/peerStore"
import { createPersonalRoot } from "../../domain/personalRoot"
import { rootIdentityProfileState } from "../../domain/identityProfileRoot"
import { certHashDefault } from "../../domain/proofs"
import { mergeIdentityAuthorityView } from "../identity/identityAuthorityStore"
import type { WorkspaceGrant } from "../../domain/model"
import * as workspaceParticipants from "../peer/workspaceParticipants"
import * as identityAuthorityStore from "../identity/identityAuthorityStore"

const token = (byte: number) => Buffer.alloc(32, byte).toString("base64url")
const config: BlindReplicaConfig = { origin: "https://rusty.example", scopeId: token(1), workspaceId: "board",
  servicePublicKey: token(2), contentKey: token(3), readToken: token(4), writeToken: token(5),
  keyEpoch: 1, policyRevision: 1, cursor: 93, lastUploaded: token(6) }

beforeEach(() => {
  vi.restoreAllMocks()
  resetIdentityStorageForTest()
  vi.spyOn(workspaceParticipants, "readWorkspaceParticipantGrant").mockImplementation(async (_id, _personId, candidate) =>
    candidate?.payload.role !== "automation" ? candidate as WorkspaceGrant | undefined : undefined)
})

async function fixture(initialRole: "editor" | "visitor" = "editor") {
  const owner = await bootstrapIdentity()
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  const authorityView = await createIdentityAuthorityView(owner.identity,
    { certificates: [owner.certificate], revocations: [] }, await rootIdentityProfileState(root))
  await mergeIdentityAuthorityView(authorityView)
  const scopeAuthoritySnapshot = { genesis: await signEnvelope(owner.privateKeys.devicePrivateKey!, { kind: "scope-genesis", version: 1,
    scopeId: "board", creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, controlEpoch: 1 }, owner.device.deviceId), grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const authority = { version: 1 as const, workspaceId: "board", ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], epoch: 1, updatedAt: "", transportSecret: token(7),
    scopeAuthoritySnapshot }
  vi.spyOn(rustyTransport, "ensureRustyWorkspaceScopeAuthority").mockImplementation(async (_profile, _access, snapshot) => ({
    workspaceId: "board", controllerPersonId: owner.identity.personId, controllerPublicKey: owner.identity.publicKey,
    controlEpoch: 1, snapshot: structuredClone(snapshot),
  }))
  const registerGrant = vi.spyOn(rustyPrincipalClient, "registerRustyResourcePrincipalGrant").mockImplementation(async options => {
    const role = options.workspaceGrant.payload.role
    const actions: ("read" | "write")[] = role === "visitor" ? ["read"] : ["read", "write"]
    const payload = { kind: "rusty-resource-principal-grant" as const, version: 1 as const,
      serviceId: await publicKeyId(options.servicePublicKey), origin: options.origin, workspaceId: options.workspaceId,
      resourceKind: "scope" as const, resourceId: options.storageScopeId, scopeId: options.storageScopeId,
      ownerPersonId: options.identity.personId, subjectPersonId: options.subjectIdentity.personId,
      subjectPublicKey: options.subjectIdentity.publicKey, grantId: options.workspaceGrant.payload.grantId,
      policyEpoch: options.workspaceGrant.payload.accessEpoch ?? 1,
      readTokenHash: await sha256Base64Url(new TextEncoder().encode(options.readToken)),
      ...(role !== "visitor" ? { writeTokenHash: await sha256Base64Url(new TextEncoder().encode(options.writeToken!)) } : {}),
      actions: [...actions], workspaceGrant: options.workspaceGrant,
      scopeAuthority: structuredClone(options.expectedScopeAuthoritySnapshot) }
    const principalGrant = await options.signAuthorization(payload)
    return { principalGrant, scopeAuthority: options.validateSnapshot(options.expectedScopeAuthoritySnapshot) }
  })
  const recipient = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), storage: (() => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) } }
  })() }).bootstrap("Participant")
  const createAccess = async (subject: typeof recipient, role: "owner" | "editor" | "visitor", selectedConfig = config) => {
    const grant = await createWorkspaceGrant(owner, "board", subject.identity.personId, role, 1)
    return { grant, access: await createBoardStorageAccess(owner, selectedConfig, grant, subject.identity.publicKey,
      async () => authority, async () => {}) }
  }
  const created = await createAccess(recipient, initialRole)
  return { owner, authority, recipient, createAccess, registerGrant, ...created }
}

async function formerOwnerAppGrantFixture() {
  const owner = (await createRecoverableIdentity("better", "Bo")).profile
  const formerApp = (await createRecoverableIdentity("better", "Former app")).profile
  const currentCandidate = await bootstrapIdentity("Current app")
  const applicationOrigin = "https://boards.example"
  const formerChallenge = "a".repeat(64)
  const currentChallenge = "b".repeat(64)
  const expiresAt = Date.now() + 90_000
  const formerRequest = await createDeviceAuthorizationRequest(formerApp, { applicationOrigin,
    challenge: formerChallenge, expiresAt })
  const formerCertificate = await issueDeviceAuthorization(owner, formerRequest,
    { applicationOrigin, challenge: formerChallenge })
  const currentRequest = await createDeviceAuthorizationRequest(currentCandidate, { applicationOrigin,
    challenge: currentChallenge, expiresAt })
  const currentApproval = await createDeviceAuthorizationApproval(owner, currentRequest, {
    applicationOrigin, challenge: currentChallenge, certificates: [owner.certificate],
  })
  const current = await adoptApprovedApplicationDevice(currentApproval, currentRequest, currentCandidate)
  const certificates = [owner.certificate, formerCertificate, current.certificate]
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  const view = await createIdentityAuthorityView(owner.identity, { certificates, revocations: [] }, await rootIdentityProfileState(root))
  await mergeIdentityAuthorityView(view)
  const scopeAuthoritySnapshot = { genesis: await signEnvelope(owner.privateKeys.devicePrivateKey!, {
    kind: "scope-genesis", version: 1, scopeId: "board",
    creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates }, controlEpoch: 1,
  }, owner.device.deviceId), grants: [], grantIssuers: [], revocations: [], controlTransfers: [] }
  const authority = { version: 1 as const, workspaceId: "board", ownerPersonId: owner.identity.personId,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: certificates, epoch: 1, updatedAt: "", transportSecret: token(7),
    scopeAuthoritySnapshot }
  vi.spyOn(rustyTransport, "ensureRustyWorkspaceScopeAuthority").mockImplementation(async (_profile, _access, snapshot) => ({
    workspaceId: "board", controllerPersonId: owner.identity.personId, controllerPublicKey: owner.identity.publicKey,
    controlEpoch: 1, snapshot: structuredClone(snapshot),
  }))
  const registerGrant = vi.spyOn(rustyPrincipalClient, "registerRustyResourcePrincipalGrant").mockImplementation(async options => {
    const role = options.workspaceGrant.payload.role
    const actions: ("read" | "write")[] = role === "visitor" ? ["read"] : ["read", "write"]
    const payload = { kind: "rusty-resource-principal-grant" as const, version: 1 as const,
      serviceId: await publicKeyId(options.servicePublicKey), origin: options.origin, workspaceId: options.workspaceId,
      resourceKind: "scope" as const, resourceId: options.storageScopeId, scopeId: options.storageScopeId,
      ownerPersonId: options.identity.personId, subjectPersonId: options.subjectIdentity.personId,
      subjectPublicKey: options.subjectIdentity.publicKey, grantId: options.workspaceGrant.payload.grantId,
      policyEpoch: options.workspaceGrant.payload.accessEpoch ?? 1,
      readTokenHash: await sha256Base64Url(new TextEncoder().encode(options.readToken)),
      ...(role !== "visitor" ? { writeTokenHash: await sha256Base64Url(new TextEncoder().encode(options.writeToken!)) } : {}),
      actions, workspaceGrant: options.workspaceGrant, scopeAuthority: structuredClone(options.expectedScopeAuthoritySnapshot) }
    const principalGrant = await options.signAuthorization(payload)
    return { principalGrant, scopeAuthority: options.validateSnapshot(options.expectedScopeAuthoritySnapshot) }
  })
  const recipient = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), storage: (() => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) } }
  })() }).bootstrap("Ray")
  const grantPayload = { kind: "workspace-grant", version: 1, grantId: crypto.randomUUID(), workspaceId: "board",
    personId: recipient.identity.personId, role: "editor", accessEpoch: 7 } satisfies WorkspaceGrant["payload"]
  const grant = await signEnvelope(formerApp.privateKeys.devicePrivateKey, grantPayload, formerApp.device.deviceId)
  return { owner, current, formerApp, authority, certificates, root, recipient, grant, registerGrant }
}

test("Participant storage works before the board is restored and stops when the grant is revoked or replaced", async () => {
  const { owner, authority, recipient, grant, access } = await fixture()
  const connection = selectBoardStorageAccess(access, config.writeToken, "editor")!
  let credential: WorkspaceMeshCredential = { ...authority, localGrant: grant }
  vi.spyOn(peerStore, "readWorkspaceAuthorization").mockImplementation(async () => [
    { workspaceId: config.workspaceId, credential, authority: credential },
  ])
  vi.spyOn(privateReplicaRepository, "getReplicaConfigurations").mockResolvedValue([connection])
  vi.spyOn(peerStore, "getWorkspaceAuthority").mockResolvedValue(authority)
  const sync = await workspaceSyncAccess({ getCurrentProfile: () => recipient }, reactive(connection), () => {})
  expect(sync.rusty.access.boardAccess).toEqual(connection.boardAccess)
  const revoked = await createWorkspaceRevocation(owner, config.workspaceId, recipient.identity.personId, 2, ["head"])
  credential = { ...credential, catalog: { revocations: [revoked] } }
  await expect(sync.ensureCurrent()).rejects.toThrow(/revoked/i)
  credential = { ...credential,
    localGrant: await createWorkspaceGrant(owner, config.workspaceId, recipient.identity.personId, "editor", 3) }
  await expect(assertParticipantStorageAccess(recipient, connection)).rejects.toThrow(/grant/i)
})

test("Given different identities, when editor and visitor receive owner-attested storage, then only editor receives writing access", async () => {
  const { authority, access, recipient, createAccess } = await fixture()
  const editor = selectBoardStorageAccess(access, config.writeToken, "editor")!
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [editor], async () => {}, recipient.identity.publicKey)
  const saved = (await getReplicaConfigurations(recipient.identity.personId))[0]!
  expect(saved).toMatchObject({ cursor: 0, lastUploaded: "", writeToken: config.writeToken, boardAccess: { mode: "write" } })

  const visitor = await createAccess(recipient, "visitor")
  const reader = selectBoardStorageAccess(visitor.access, config.writeToken, "visitor")!
  expect(JSON.stringify(reader)).not.toContain(config.writeToken)
  expect(reader.writeToken).toBe("")
  expect(parseReplicaConfig(JSON.stringify(reader)).boardAccess?.mode).toBe("read")
  expect(selectBoardStorageAccess(access, "", "editor")).toBeUndefined()
})

test("Given a visitor connection, when Rusty loses the upgrade reply and the owner retries, then only the accepted editor grant enables writes", async () => {
  const { owner, authority, recipient, access, registerGrant } = await fixture("visitor")
  const personId = recipient.identity.personId
  const reader = selectBoardStorageAccess(access, config.writeToken, "visitor")!
  await receiveBoardStorageAccess(personId, "board", authority, "visitor", [reader], async () => {}, recipient.identity.publicKey)

  const grant = await createWorkspaceGrant(owner, "board", personId, "editor", 2)
  const upgrade = () => createBoardStorageAccess(owner, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})
  registerGrant.mockRejectedValueOnce(new Error("Lost Rusty registration acknowledgement"))

  await expect(upgrade()).rejects.toThrow("Lost Rusty registration acknowledgement")
  expect(await getReplicaConfigurations(personId)).toMatchObject([{ writeToken: "", boardAccess: reader.boardAccess }])

  const writer = selectBoardStorageAccess(await upgrade(), config.writeToken, "editor")!
  await receiveBoardStorageAccess(personId, "board", authority, "editor", [writer], async () => {}, recipient.identity.publicKey)
  expect(writer.boardAccess?.authorization.payload.workspaceGrant).toEqual(grant)
  expect(await getReplicaConfigurations(personId)).toMatchObject([{
    writeToken: config.writeToken, boardAccess: writer.boardAccess,
  }])
})

test("Given an unchanged editor grant signed by another active Bo app device, when current Bo reattests Rusty, then preserve the grant and sign storage access with the current device", async () => {
  const { current, authority, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  expect(current.identity.personId).toBe(authority.ownerPersonId)
  expect(current.device.deviceId).not.toBe(grant.signerKeyId)

  const access = await createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})

  expect(access.authorization.payload.workspaceGrant).toEqual(grant)
  expect(access.authorization.payload).toMatchObject({ subjectPersonId: recipient.identity.personId,
    subjectPublicKey: recipient.identity.publicKey, grantId: grant.payload.grantId, policyEpoch: 7, actions: ["read", "write"] })
  expect(access.authorization.signerKeyId).toBe(current.device.deviceId)
  expect(access.principalGrant?.signerKeyId).toBe(current.device.deviceId)
  expect(registerGrant).toHaveBeenCalledWith(expect.objectContaining({ deviceId: current.device.deviceId,
    devicePublicKey: current.device.publicKey, workspaceGrant: grant, subjectIdentity: {
      personId: recipient.identity.personId, publicKey: recipient.identity.publicKey, displayName: "",
    } }))
})

test("Given a newer editor membership, when retiring the previous Rusty principal, then bind the exact older grant and abort if membership changes", async () => {
  const { current, authority, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  await createBoardStorageAccess(current, config, grant, recipient.identity.publicKey, async () => authority, async () => {})
  const sign = registerGrant.mock.lastCall![0].signRevocation!
  const payload = { kind: "rusty-resource-principal-revocation" as const, version: 1 as const,
    serviceId: await publicKeyId(config.servicePublicKey), origin: config.origin, storageScopeId: config.scopeId,
    workspaceId: "board", subjectPersonId: recipient.identity.personId, grantId: "previous-grant", policyEpoch: 2, requestHash: token(8) }
  expect((await sign(payload)).payload).toEqual(payload)
  await expect(sign({ ...payload, policyEpoch: grant.payload.accessEpoch! })).rejects.toThrow(/older/)
  await expect(sign({ ...payload, subjectPersonId: "another-person" })).rejects.toThrow(/subject/)
  vi.mocked(workspaceParticipants.readWorkspaceParticipantGrant).mockResolvedValue(undefined)
  await expect(sign(payload)).rejects.toThrow(/membership changed/i)
})

test("Given membership and storage are signed by later devices of the same owner, when genesis predates both devices, then transfer their verified chains without rewriting genesis", async () => {
  const { owner, current, formerApp, authority, recipient, grant } = await formerOwnerAppGrantFixture()
  const original = authority.scopeAuthoritySnapshot
  const genesis = await signEnvelope(owner.privateKeys.devicePrivateKey, { ...original.genesis.payload,
    creator: { ...original.genesis.payload.creator, certificates: [owner.certificate] } }, owner.device.deviceId)
  const legacy = { ...authority, scopeAuthoritySnapshot: { ...original, genesis } }
  const access = await createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => legacy, async () => {})
  const selected = selectBoardStorageAccess(access, config.writeToken, "editor")!
  await receiveBoardStorageAccess(recipient.identity.personId, "board", legacy, "editor", [selected], async () => {}, recipient.identity.publicKey)
  expect((await getReplicaConfigurations(recipient.identity.personId))[0]?.boardAccess?.mode).toBe("write")
  expect(access.certificates.map(certificate => certificate.payload.deviceId)).toEqual(expect.arrayContaining([
    formerApp.device.deviceId, current.device.deviceId,
  ]))
  expect(legacy.scopeAuthoritySnapshot.genesis).toEqual(genesis)
  const incomplete = structuredClone(selected)
  incomplete.boardAccess!.certificates = access.certificates.filter(certificate => certificate.payload.deviceId !== formerApp.device.deviceId)
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", legacy, "editor", [incomplete], async () => {}, recipient.identity.publicKey))
    .rejects.toThrow(/signer|certificate|scope controller/i)
})

test("Given a revoked former Bo device, when its old workspace grant is presented, then refuse reattestation before Rusty registration", async () => {
  const { owner, current, formerApp, authority, certificates, root, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  const evidence = await verifyIdentityDeviceAuthority(owner.identity, { certificates, revocations: [] })
  const revocation = await createDeviceRevocation(owner, evidence, formerApp.device.deviceId, await rootIdentityProfileState(root))
  const revokedView = await createIdentityAuthorityView(owner.identity, { certificates, revocations: [revocation] },
    await rootIdentityProfileState(root))
  await mergeIdentityAuthorityView(revokedView)

  await expect(createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})).rejects.toThrow(/revoked/i)
  expect(registerGrant).not.toHaveBeenCalled()
})

test("Given a verified grant authority that is revoked locally during Rusty setup, when reattesting, then abort before principal registration", async () => {
  const { owner, current, formerApp, authority, certificates, root, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  const evidence = await verifyIdentityDeviceAuthority(owner.identity, { certificates, revocations: [] })
  const revocation = await createDeviceRevocation(owner, evidence, formerApp.device.deviceId, await rootIdentityProfileState(root))
  const revokedView = await createIdentityAuthorityView(owner.identity, { certificates, revocations: [revocation] },
    await rootIdentityProfileState(root))
  vi.mocked(rustyTransport.ensureRustyWorkspaceScopeAuthority).mockImplementation(async (_profile, _access, snapshot) => {
    await mergeIdentityAuthorityView(revokedView)
    return { workspaceId: "board", controllerPersonId: owner.identity.personId,
      controllerPublicKey: owner.identity.publicKey, controlEpoch: 1, snapshot: structuredClone(snapshot) }
  })

  await expect(createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})).rejects.toThrow(/identity authority changed/i)
  expect(registerGrant).not.toHaveBeenCalled()
})

test("Given a foreign, forged, or modified former-device grant, when reattesting, then refuse it before Rusty registration", async () => {
  const { current, authority, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  const foreign = (await createRecoverableIdentity("better", "Foreign signer")).profile
  const foreignGrant = await signEnvelope(foreign.privateKeys.devicePrivateKey, grant.payload, foreign.device.deviceId)
  const invalidGrants = [
    { ...grant, signature: token(9) },
    { ...grant, payload: { ...grant.payload, role: "visitor" as const } },
    { ...grant, payload: { ...grant.payload, personId: await publicKeyId(foreign.identity.publicKey) } },
    foreignGrant,
  ]

  for (const invalidGrant of invalidGrants) {
    await expect(createBoardStorageAccess(current, config, invalidGrant, recipient.identity.publicKey,
      async () => authority, async () => {})).rejects.toThrow()
  }
  expect(registerGrant).not.toHaveBeenCalled()
})

test("Given Rusty registration loses its first acknowledgement, when the same grant is retried, then preserve its exact scope", async () => {
  const { current, authority, recipient, grant, registerGrant } = await formerOwnerAppGrantFixture()
  registerGrant.mockRejectedValueOnce(new Error("Lost Rusty registration acknowledgement"))
  const create = () => createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})

  await expect(create()).rejects.toThrow("Lost Rusty registration acknowledgement")
  const retried = await create()

  expect(registerGrant).toHaveBeenCalledTimes(2)
  expect(registerGrant.mock.calls[0]![0].workspaceGrant).toEqual(grant)
  expect(registerGrant.mock.calls[1]![0].workspaceGrant).toEqual(grant)
  expect(retried.authorization.payload.workspaceGrant).toEqual(grant)
  expect(retried.authorization.payload.actions).toEqual(["read", "write"])
})

test("Given an owner's attestation, when an editor forwards it with owner offline, then another editor verifies and installs it", async () => {
  const { authority, access, recipient } = await fixture()
  const forwarded = selectBoardStorageAccess(access, config.writeToken, "editor")!
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [forwarded], async () => {}, recipient.identity.publicKey)
  expect((await getReplicaConfigurations(recipient.identity.personId))[0]!.origin).toBe(config.origin)
})

test("Given a previously accepted storage grant, when scope control transfers, then preserve the historical owner signature", async () => {
  const { owner, access, recipient, authority } = await fixture()
  const successor = await new BrowserIdentityStore({ storageKey: crypto.randomUUID(), storage: (() => {
    const values = new Map<string, string>()
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) } }
  })() }).bootstrap("Successor")
  const transferPayload = meshRustRuntime().state.createScopeControlTransferPayload({ snapshot: authority.scopeAuthoritySnapshot,
    toController: { personId: successor.identity.personId, publicKey: successor.identity.publicKey,
      certificates: [successor.certificate] } }, Date.now()) as { kind: string }
  const transfer = await signEnvelope(owner.privateKeys.devicePrivateKey!, transferPayload, owner.device.deviceId)
  const scopeAuthoritySnapshot = { ...authority.scopeAuthoritySnapshot, controlTransfers: [transfer] }
  const next = { ...authority, ownerPersonId: successor.identity.personId, ownerPublicKey: successor.identity.publicKey,
    ownerCertificates: [successor.certificate], scopeAuthoritySnapshot }
  meshRustRuntime().state.validateScopeAuthority(scopeAuthoritySnapshot, Date.now())

  await receiveBoardStorageAccess(recipient.identity.personId, "board", next, "editor",
    [selectBoardStorageAccess(access, config.writeToken, "editor")!], async () => {}, recipient.identity.publicKey)

  expect((await getReplicaConfigurations(recipient.identity.personId))[0]).toMatchObject({
    workspaceId: "board", origin: config.origin, boardAccess: { mode: "write" }, writeToken: config.writeToken,
  })
})

test("Given an active owner app device missing from immutable scope history, when its explicit root-bound attestation arrives, then accept it", async () => {
  const { owner, current, authority, recipient } = await formerOwnerAppGrantFixture()
  const originalSnapshot = authority.scopeAuthoritySnapshot
  const oldController = { ...originalSnapshot.genesis.payload.creator, certificates: [owner.certificate] }
  authority.scopeAuthoritySnapshot = { ...originalSnapshot, genesis: await signEnvelope(owner.privateKeys.devicePrivateKey!, {
    ...originalSnapshot.genesis.payload, creator: oldController,
  }, owner.device.deviceId) }
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor")
  const access = await createBoardStorageAccess(current, config, grant, recipient.identity.publicKey,
    async () => authority, async () => {})
  const forwarded = selectBoardStorageAccess(access, config.writeToken, "editor")!
  const tampered = structuredClone(forwarded)
  tampered.boardAccess!.certificates[0] = { ...tampered.boardAccess!.certificates[0]!, signature: token(9) }
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [tampered], async () => {},
    recipient.identity.publicKey)).rejects.toThrow()
  const missingChain = structuredClone(forwarded)
  missingChain.boardAccess!.certificates = []
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [missingChain], async () => {},
    recipient.identity.publicKey)).rejects.toThrow()
  const stranger = (await createRecoverableIdentity("better", "Unrelated signer")).profile
  const wrongRoot = structuredClone(forwarded)
  wrongRoot.boardAccess!.certificates = [stranger.certificate]
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [wrongRoot], async () => {},
    recipient.identity.publicKey)).rejects.toThrow()
  const revokedRecord = await createWorkspaceDeviceRevocation(owner, "board", owner.identity.personId,
    current.device.deviceId, ["head"], [owner.certificate])
  const revokedAuthority = { ...authority, catalog: { deviceRevocations: [revokedRecord] } }
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", revokedAuthority, "editor", [forwarded], async () => {},
    recipient.identity.publicKey)).rejects.toThrow(/revoked/i)

  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [forwarded], async () => {},
    recipient.identity.publicKey)

  expect((await getReplicaConfigurations(recipient.identity.personId))[0]).toMatchObject({
    workspaceId: "board", boardAccess: { mode: "write" },
  })
})

test("Given a forged token, signature, foreign board or revoked session, when received, then no credentials are installed", async () => {
  const { authority, access, recipient } = await fixture()
  const valid = selectBoardStorageAccess(access, config.writeToken, "editor")!
  for (const value of [{ ...valid, writeToken: token(8) }, { ...valid, workspaceId: "foreign" },
    { ...valid, boardAccess: { ...valid.boardAccess!, authorization: { ...valid.boardAccess!.authorization, signature: token(9) } } },
    { ...valid, boardAccess: { ...valid.boardAccess!, principalGrant: { ...valid.boardAccess!.principalGrant!, signature: token(9) } } }]) {
    await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [value], async () => {}, recipient.identity.publicKey)).rejects.toThrow()
  }
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [valid], async () => {
    throw new Error("revoked")
  }, recipient.identity.publicKey)).rejects.toThrow("revoked")
  expect(await getReplicaConfigurations(recipient.identity.personId)).toEqual([])
})

test("Given current credentials, when an older policy or changed same-revision attestation arrives, then retain current storage", async () => {
  const { owner, authority, access, grant, recipient } = await fixture()
  const newerConfig = { ...config, policyRevision: 2 }
  const newerAccess = await createBoardStorageAccess(owner, newerConfig, grant, recipient.identity.publicKey, async () => authority, async () => {})
  const newer = selectBoardStorageAccess(newerAccess, config.writeToken, "editor")!
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor", [newer], async () => {}, recipient.identity.publicKey)
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor",
    [selectBoardStorageAccess(access, config.writeToken, "editor")!], async () => {}, recipient.identity.publicKey)
  const changed = await createBoardStorageAccess(owner, { ...newerConfig, contentKey: token(10) }, grant, recipient.identity.publicKey, async () => authority, async () => {})
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor",
    [selectBoardStorageAccess(changed, config.writeToken, "editor")!], async () => {}, recipient.identity.publicKey)).rejects.toThrow(/revision/i)
  expect((await getReplicaConfigurations(recipient.identity.personId))[0]!.policyRevision).toBe(2)
})

test("Given a visitor grant, when writing credentials arrive, then reject rather than persist a capability above the current role", async () => {
  const { authority, access, recipient } = await fixture()
  await expect(receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "visitor",
    [selectBoardStorageAccess(access, config.writeToken, "editor")!], vi.fn(async () => {}), recipient.identity.publicKey)).rejects.toThrow()
  expect(await getReplicaConfigurations(recipient.identity.personId)).toEqual([])
})

test("Given a privately configured owner connection, when recipient sharing runs, then the owner record is never replaced", async () => {
  const { owner, authority, createAccess } = await fixture()
  const ownerAccess = await createAccess(owner, "owner")
  await setReplicaPreference(owner.identity.personId, config)
  await receiveBoardStorageAccess(owner.identity.personId, "board", authority, "owner",
    [selectBoardStorageAccess(ownerAccess.access, config.writeToken, "owner")!], async () => {}, owner.identity.publicKey)
  expect((await getReplicaConfigurations(owner.identity.personId))[0]!.boardAccess).toBeUndefined()
})

test("Given Rusty registration is pending or offline, when mesh metadata is read, then publish P2P metadata and disclose access only after retry", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  registerGrant.mockClear()
  registerGrant.mockRejectedValueOnce(new Error("Rusty is offline"))
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor",
    grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "visitor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await expect(sender.read(peer)).resolves.toEqual([])
  expect(registerGrant).not.toHaveBeenCalled()
  await expect(sender.prepare(peer)).rejects.toThrow("Rusty is offline")
  await expect(sender.read(peer)).resolves.toEqual([])
  await sender.prepare(peer)
  const [payload] = await sender.read(peer) as Array<{ connections: BlindReplicaConfig[] }>
  expect(payload!.connections[0]!.boardAccess!.principalGrant?.payload).toMatchObject({
    workspaceGrant: grant, subjectPersonId: recipient.identity.personId, policyEpoch: 4,
  })
  expect(registerGrant).toHaveBeenCalledTimes(2)
  expect(registerGrant.mock.calls.every(call => call[0].workspaceGrant === grant || JSON.stringify(call[0].workspaceGrant) === JSON.stringify(grant))).toBe(true)
})

test("Given optional Identity authority is missing, when mesh metadata is read, then publish base metadata", async () => {
  const { owner, authority, recipient } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  vi.spyOn(identityAuthorityStore, "requireIdentityAuthorityView").mockRejectedValue(new Error("Identity authority unavailable"))
  await expect(sender.prepare(peer)).rejects.toThrow("Identity authority unavailable")
  await expect(sender.read(peer)).resolves.toEqual([])
})

test("Given malformed optional Rusty access, when mesh metadata is read, then publish base metadata", async () => {
  const { owner, authority, recipient } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  vi.spyOn(privateReplicaRepository, "getReplicaConfigurations").mockResolvedValue([
    { ...config, boardAccess: { malformed: true } } as unknown as BlindReplicaConfig,
  ])
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(peer)
  await expect(sender.read(peer)).resolves.toEqual([])
})

test("Given optional Rusty read falls back after session replacement, when returning base metadata, then reject the stale session", async () => {
  const { owner, authority } = await fixture()
  let guardCalls = 0
  const peers = { getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers,
    guard: async () => { if (++guardCalls === 2) throw new Error("session replaced") } })
  await expect(sender.prepare({ person: "peer", device: "device" })).rejects.toThrow("session replaced")
})
test("Given a session guard fails during optional authority lookup, when metadata read continues, then reject the stale session", async () => {
  const { owner, authority } = await fixture()
  let guardCalls = 0
  const peers = { getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers,
    guard: async () => { if (++guardCalls === 2) throw new Error("session revoked") } })
  await expect(sender.prepare({ person: "peer", device: "device" })).rejects.toThrow("session revoked")
})
test("Given the owner changes saved Rusty credentials during registration, when preparation finishes, then reject the stale access and publish no capability", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  registerGrant.mockClear()
  const original = registerGrant.getMockImplementation()!
  registerGrant.mockImplementation(async options => {
    await setReplicaPreference(owner.identity.personId, { ...config, readToken: token(25), policyRevision: 2 })
    return original(options)
  })
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor",
    grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await expect(sender.prepare(peer)).rejects.toThrow(/changed/i)
  await expect(sender.read(peer)).resolves.toEqual([])
  expect(registerGrant).toHaveBeenCalledTimes(1)
})

test("Given workspace authority changes during registration, when preparation finishes, then discard the staged access", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  registerGrant.mockClear()
  let currentAuthority = authority
  const original = registerGrant.getMockImplementation()!
  registerGrant.mockImplementation(async options => {
    const result = await original(options)
    currentAuthority = { ...authority, epoch: 2, updatedAt: new Date().toISOString() }
    return result
  })
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor",
    grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => currentAuthority, getWorkspaceAuthority: async () => currentAuthority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await expect(sender.prepare(peer)).rejects.toThrow(/changed/i)
  await expect(sender.read(peer)).resolves.toEqual([])
})

test("Given a signed visitor membership, when owner prepares Rusty access, then bind a read-only principal grant to that exact person and policy epoch", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor", 4)
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor",
    grant, ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const remote = { workspaceId: "board", personId: recipient.identity.personId, deviceId: recipient.device.deviceId,
    endpoint: "iroh://visitor", transportSecret: token(8), role: "visitor" as const,
    lastSeen: new Date().toISOString(), advertisement: member }
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority, getPeer: async () => remote } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: member }
  await sender.prepare(peer)
  const [payload] = await sender.read(peer) as Array<{ connections: BlindReplicaConfig[] }>
  const packet = { boardStorageAccess: payload!.connections }
  const authorization = packet.boardStorageAccess[0]!.boardAccess!.authorization

  expect(authorization.payload).toMatchObject({
    version: 2,
    subjectPersonId: recipient.identity.personId,
    subjectPublicKey: recipient.identity.publicKey,
    actions: ["read"],
    policyEpoch: 4,
    grantId: grant.payload.grantId,
  })
  expect(packet.boardStorageAccess[0]!.boardAccess!.principalGrant).toMatchObject({
    payload: {
      kind: "rusty-resource-principal-grant",
      version: 1,
      workspaceId: "board",
      resourceKind: "scope",
      resourceId: config.scopeId,
      scopeId: config.scopeId,
      ownerPersonId: owner.identity.personId,
      subjectPersonId: recipient.identity.personId,
      subjectPublicKey: recipient.identity.publicKey,
      grantId: grant.payload.grantId,
      policyEpoch: 4,
      actions: ["read"],
      workspaceGrant: grant,
    },
  })
  expect(JSON.stringify(authorization.payload)).not.toContain(config.writeToken)
  expect(Object.hasOwn(registerGrant.mock.lastCall![0], "writeToken")).toBe(false)
})

test("Given a signed workspace authority snapshot absent from the mesh credential projection, when owner shares Rusty, then use the authoritative snapshot", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 3)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const { scopeAuthoritySnapshot, ...credential } = authority
  expect(scopeAuthoritySnapshot).toEqual(authority.scopeAuthoritySnapshot)
  const peers = { getWorkspaceCredential: async () => credential,
    getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement })
  } as unknown as PeerStore
  registerGrant.mockClear()
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(peer)
  const [payload] = await sender.read(peer) as Array<{ connections: BlindReplicaConfig[] }>
  const packet = { boardStorageAccess: payload!.connections }
  expect(packet.boardStorageAccess[0]!.boardAccess!.principalGrant?.payload.scopeAuthority).toEqual(authority.scopeAuthoritySnapshot)
  expect(registerGrant).toHaveBeenCalledTimes(1)
})

test("Given an editor membership, when owner prepares Rusty access, then grant read and write to that editor only", async () => {
  const { owner, authority, recipient } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 7)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(peer)
  const [payload] = await sender.read(peer) as Array<{ connections: BlindReplicaConfig[] }>
  const packet = { boardStorageAccess: payload!.connections }
  expect(packet.boardStorageAccess[0]!.boardAccess!.principalGrant?.payload).toMatchObject({
    subjectPersonId: recipient.identity.personId,
    subjectPublicKey: recipient.identity.publicKey,
    actions: ["read", "write"],
    policyEpoch: 7,
    grantId: grant.payload.grantId,
  })
  const principalGrant = JSON.stringify(packet.boardStorageAccess[0]!.boardAccess!.principalGrant)
  expect(principalGrant).not.toContain(config.readToken)
  expect(principalGrant).not.toContain(config.writeToken)
})

test("Given a cached editor attestation and a newer visitor grant, when metadata is read again, then do not disclose the old writing capability", async () => {
  const { owner, authority, recipient } = await fixture()
  const editorGrant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant: editorGrant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(peer)

  const visitorGrant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor", 5)
  vi.mocked(workspaceParticipants.readWorkspaceParticipantGrant).mockResolvedValueOnce(visitorGrant)
  await expect(sender.read(peer)).rejects.toThrow(/membership/i)
})

test("Given a cached access and a revoked owner device, when metadata is read, then retain P2P metadata and disclose no Rusty capability", async () => {
  const { owner, current, authority, recipient } = await formerOwnerAppGrantFixture()
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: current, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(peer)
  expect(await sender.read(peer)).toHaveLength(1)

  const authorityView = await import("../identity/identityAuthorityStore").then(module => module.requireIdentityAuthorityView(owner.identity.personId))
  const root = createPersonalRoot(owner, await certHashDefault(owner.certificate))
  const profileState = await rootIdentityProfileState(root)
  const identityAuthority = await verifyIdentityDeviceAuthority(owner.identity,
    { certificates: authorityView.certificates, revocations: authorityView.revocations })
  const revocation = await createDeviceRevocation(owner, identityAuthority, current.device.deviceId, profileState)
  const revokedView = await createIdentityAuthorityView(owner.identity,
    { certificates: authorityView.certificates, revocations: [revocation] }, profileState)
  await mergeIdentityAuthorityView(revokedView)

  await expect(sender.read(peer)).rejects.toThrow(/revoked/i)
  await expect(sender.prepare(peer)).rejects.toThrow(/revoked/i)
})

test("Given owner-device revocation during principal registration, when preparation finishes, then discard staged access", async () => {
  const { owner, current, authority, recipient, root, registerGrant } = await formerOwnerAppGrantFixture()
  const originalRegister = registerGrant.getMockImplementation()!
  registerGrant.mockImplementation(async options => {
    const registered = await originalRegister(options)
    const view = await import("../identity/identityAuthorityStore").then(module => module.requireIdentityAuthorityView(owner.identity.personId))
    const evidence = await verifyIdentityDeviceAuthority(owner.identity,
      { certificates: view.certificates, revocations: view.revocations })
    const profileState = await rootIdentityProfileState(root)
    const revocation = await createDeviceRevocation(owner, evidence, current.device.deviceId, profileState)
    const revokedView = await createIdentityAuthorityView(owner.identity,
      { certificates: view.certificates, revocations: [revocation] }, profileState)
    await mergeIdentityAuthorityView(revokedView)
    return registered
  })
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor", 4)
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: authority.ownerCertificates })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, role: "editor", advertisement }) } as unknown as PeerStore
  await setReplicaPreference(owner.identity.personId, config)
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: current, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await expect(sender.prepare(peer)).rejects.toThrow(/revoked/i)
  await expect(sender.read(peer)).rejects.toThrow(/revoked/i)
  expect(registerGrant).toHaveBeenCalledTimes(1)
})

test.each([false, true])("Given an owner peer and Rusty configured=%s, when exchanging workspace metadata, then do not require a participant grant or share storage", async configured => {
  const { owner, authority, registerGrant } = await fixture()
  registerGrant.mockClear()
  if (configured) await setReplicaPreference(owner.identity.personId, config)
  const advertisement = await createPeerAdvertisement(owner, { workspaceId: "board", endpoint: "iroh://owner",
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: owner.identity.personId, deviceId: owner.device.deviceId, role: "owner", advertisement }) } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: owner.identity.personId, device: owner.device.deviceId, member: advertisement }
  await expect(sender.prepare(peer)).resolves.toBeUndefined()
  await expect(sender.read(peer)).resolves.toEqual([])
  expect(registerGrant).not.toHaveBeenCalled()
})

test("Given the Rusty scope control ledger, when sharing participant storage, then register the exact accepted ledger before disclosure", async () => {
  const { access, authority, registerGrant } = await fixture()
  const principal = access.principalGrant!
  expect(principal.payload.scopeAuthority).toEqual(authority.scopeAuthoritySnapshot)
  expect(registerGrant).toHaveBeenCalledTimes(1)
  expect(registerGrant.mock.calls[0]![0]).toMatchObject({
    storageScopeId: config.scopeId,
    workspaceId: "board",
    expectedScopeAuthoritySnapshot: authority.scopeAuthoritySnapshot,
    workspaceGrant: access.authorization.payload.workspaceGrant,
    readToken: config.readToken,
    writeToken: config.writeToken,
  })
  expect(registerGrant.mock.calls[0]![0].signAuthorization).toBeTypeOf("function")
})

test("Given Rusty rejects principal registration, when preparing board access, then do not return an attestation", async () => {
  const { createAccess, registerGrant, recipient } = await fixture()
  registerGrant.mockRejectedValueOnce(new Error("Rusty registration failed"))
  await expect(createAccess(recipient, "editor")).rejects.toThrow("Rusty registration failed")
})

test("Given a removed connection tombstone, when a peer replays earlier access, then do not resurrect that connection", async () => {
  const { authority, access, recipient } = await fixture()
  const connection = selectBoardStorageAccess(access, config.writeToken, "editor")!
  const personId = recipient.identity.personId
  await receiveBoardStorageAccess(personId, "board", authority, "editor", [connection], async () => {}, recipient.identity.publicKey)
  await setReplicaPreference(personId, (await getReplicaConfigurations(personId))[0]!, true)
  await receiveBoardStorageAccess(personId, "board", authority, "editor", [connection], async () => {}, recipient.identity.publicKey)
  expect(await getReplicaConfigurations(personId)).toEqual([])
})

test("Given an editor changed to visitor, when read access arrives, then remove the stored writing capability", async () => {
  const { authority, access, recipient, createAccess } = await fixture()
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "editor",
    [selectBoardStorageAccess(access, config.writeToken, "editor")!], async () => {}, recipient.identity.publicKey)
  await receiveBoardStorageAccess(recipient.identity.personId, "board", authority, "visitor",
    [selectBoardStorageAccess((await createAccess(recipient, "visitor")).access, config.writeToken, "visitor")!], async () => {}, recipient.identity.publicKey)
  expect((await getReplicaConfigurations(recipient.identity.personId))[0]!.writeToken).toBe("")
})

test("Given legacy identical reading and writing tokens, when owner prepares participant sharing, then require separate tokens before disclosure", async () => {
  const { owner, authority } = await fixture()
  const grant = await createWorkspaceGrant(owner, "board", owner.identity.personId, "owner")
  await expect(createBoardStorageAccess(owner, { ...config, writeToken: config.readToken }, grant, owner.identity.publicKey, async () => authority, async () => {}))
    .rejects.toThrow(/separate/i)
})

test("Given a verified visitor, when Rusty access is prepared and sent as a peer payload, then only its reading capability is accepted", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const advertisement = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority,
    getPeer: async () => ({ personId: recipient.identity.personId, deviceId: recipient.device.deviceId, advertisement }) } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const visitor = { person: recipient.identity.personId, device: recipient.device.deviceId, member: advertisement }
  await sender.prepare(visitor)
  const [payload] = await sender.read(visitor)
  expect(JSON.stringify(payload)).not.toContain(config.writeToken)
  const receivingPeers = { getWorkspaceCredential: async () => ({ ...authority, localGrant: grant }),
    getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const receiver = createRustyPeerPayload({ workspaceId: "board", profile: recipient, peers: receivingPeers, guard: async () => {} })
  expect(await receiver.receive({ person: owner.identity.personId, device: owner.device.deviceId }, payload, async () => {})).toBe(true)
  expect((await getReplicaConfigurations(recipient.identity.personId))[0]!.boardAccess?.mode).toBe("read")
})

test("Given an SDK-verified peer bundle without a peer-store projection, when sharing Rusty, then send only its approved capability", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const payload = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const send = vi.fn(async (_value, ensureCurrent) => { await ensureCurrent() })
  await payload.sendPeerPayload({ person: recipient.identity.personId, device: recipient.device.deviceId, member } as never, send)
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.stringify(send.mock.calls[0]![0])).not.toContain(config.writeToken)
})

test("Given a guest sending to the owner, when the owner bundle has no grant, then do not publish Rusty credentials", async () => {
  const { owner, authority, recipient } = await fixture()
  const member = await createPeerAdvertisement(owner, { workspaceId: "board", endpoint: "iroh://owner" })
  const peers = { getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const payload = createRustyPeerPayload({ workspaceId: "board", profile: recipient, peers, guard: async () => {} })
  const send = vi.fn()
  await payload.sendPeerPayload({ person: owner.identity.personId, device: owner.device.deviceId, member }, send)
  expect(send).not.toHaveBeenCalled()
})

test("Given a signed visitor payload, when its read token is forged, then the SDK receive path rejects it", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const ownerPeers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers: ownerPeers, guard: async () => {} })
  const visitor = { person: recipient.identity.personId, device: recipient.device.deviceId, member }
  await sender.prepare(visitor)
  const [original] = await sender.read(visitor) as Array<{ connections: BlindReplicaConfig[] }>
  const forged = structuredClone(original!)
  forged.connections[0]!.readToken = token(43)
  const receiverPeers = { getWorkspaceCredential: async () => ({ ...authority, localGrant: grant }),
    getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const receiver = createRustyPeerPayload({ workspaceId: "board", profile: recipient, peers: receiverPeers, guard: async () => {} })
  await expect(receiver.receive({ person: owner.identity.personId, device: owner.device.deviceId }, forged, async () => {})).rejects.toThrow()
  expect(await getReplicaConfigurations(recipient.identity.personId)).toEqual([])
})

test("Given Rusty credentials change before peer delivery, when the SDK send guard runs, then withhold the stale capability", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const send = vi.fn(async (_payload, ensureCurrent) => {
    await setReplicaPreference(owner.identity.personId, { ...config, readToken: token(44), writeToken: token(45) })
    await ensureCurrent()
  })
  await expect(sender.sendPeerPayload({ person: recipient.identity.personId, device: recipient.device.deviceId, member }, send)).rejects.toThrow(/changed/i)
})

test("Given a verified invitation peer, when Rusty and chat payloads share the SDK route, then only this board's signed reading capability is delivered", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  await setReplicaPreference(owner.identity.personId, { ...config, workspaceId: "another-board", scopeId: token(22) })
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const ownerPeers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const guestPeers = { getWorkspaceCredential: async () => ({ ...authority, localGrant: grant }), getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createInvitationPayload } = await import("../peer/workspaceInvitationPayload")
  const sender = createInvitationPayload("board", owner, {}, async () => {}, ownerPeers)
  const receiver = createInvitationPayload("board", recipient, {}, async () => {}, guestPeers)
  const visitor = { person: recipient.identity.personId, device: recipient.device.deviceId, member }
  const delivered: unknown[] = []
  await sender.sendPeerPayload(visitor, async (value, ensureCurrent) => {
    await ensureCurrent?.()
    delivered.push(value)
    await receiver.receivePeerPayload({ person: owner.identity.personId, device: owner.device.deviceId }, value, async () => {})
  })
  expect(delivered).toHaveLength(1)
  expect(JSON.stringify(delivered)).not.toContain(config.writeToken)
  expect(JSON.stringify(delivered)).not.toContain("another-board")
  const saved = await getReplicaConfigurations(recipient.identity.personId)
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({ workspaceId: "board", writeToken: "" })
})

test("Given an editor membership, when the verified peer receives Rusty access, then both reading and writing are bound to that editor", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member }
  await sender.prepare(peer)
  const [payload] = await sender.read(peer) as Array<{ connections: BlindReplicaConfig[] }>
  expect(payload!.connections[0]).toMatchObject({ readToken: config.readToken, writeToken: config.writeToken,
    boardAccess: { mode: "write", authorization: { payload: { subjectPersonId: recipient.identity.personId } } } })
})

test("Given an attested peer loses membership before delivery, when the SDK checks the payload, then no capability is disclosed", async () => {
  const { owner, authority, recipient } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "editor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://editor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const peer = { person: recipient.identity.personId, device: recipient.device.deviceId, member }
  await sender.prepare(peer)
  vi.mocked(workspaceParticipants.readWorkspaceParticipantGrant).mockResolvedValueOnce(undefined)
  await expect(sender.read(peer)).rejects.toThrow(/membership/i)
})

test("Given one of two Rusty registrations is offline, when the verified peer is sent access, then deliver the ready scope and retain a retry", async () => {
  const { owner, authority, recipient, registerGrant } = await fixture()
  await setReplicaPreference(owner.identity.personId, config)
  await setReplicaPreference(owner.identity.personId, { ...config, origin: "https://second-rusty.example", scopeId: token(22) })
  registerGrant.mockClear()
  registerGrant.mockRejectedValueOnce(new Error("Rusty offline"))
  const grant = await createWorkspaceGrant(owner, "board", recipient.identity.personId, "visitor")
  const member = await createPeerAdvertisement(recipient, { workspaceId: "board", endpoint: "iroh://visitor", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate] })
  const peers = { getWorkspaceCredential: async () => authority, getWorkspaceAuthority: async () => authority } as unknown as PeerStore
  const { createRustyPeerPayload } = await import("./rustyPeerPayload")
  const sender = createRustyPeerPayload({ workspaceId: "board", profile: owner, peers, guard: async () => {} })
  const sent: unknown[] = []
  await expect(sender.sendPeerPayload({ person: recipient.identity.personId, device: recipient.device.deviceId, member },
    async (value, ensureCurrent) => { await ensureCurrent?.(); sent.push(value) })).rejects.toThrow("Rusty offline")
  expect(sent).toHaveLength(1)
  expect(registerGrant).toHaveBeenCalledTimes(2)
})
