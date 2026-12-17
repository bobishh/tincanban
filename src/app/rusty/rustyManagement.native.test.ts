import { spawn, type ChildProcess } from "node:child_process"
import { createServer } from "node:net"
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { effectScope, reactive, ref } from "vue"
import { useBlindReplication } from "./useBlindReplication"
import { replicaKey } from "./replicationHealth"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import * as Automerge from "@automerge/automerge/slim"
import { adoptEnrolledIdentity, bootstrapIdentity as bootstrapRawIdentity, createIdentityRecovery,
  resetIdentityStorageForTest, sha256Base64Url, signEnvelope, toBase64Url } from "../../domain/identity"
import { createPersonalRoot, registerWorkspaceInRoot } from "../../domain/personalRoot"
import { createWorkspaceDoc } from "../../test/boardFixture"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import { certHashDefault, createDelegatedCertificate, defaultProofStore } from "../../domain/proofs"
import { defaultStorage } from "../../storage"
import { deleteLocal } from "../../localDb"
import { exportPrivateReplicaState, getIdentityReplicaConfigurations, getPrivateReplicaProgress, getReplicaConfigurations,
  receivePrivateReplicaState, setReplicaPreference } from "./privateReplicaRepository"
import { RustyManagementRepository } from "./rustyManagementRepository"
import { ensureIdentityReplicaConnection } from "../identity/identityReplicaConnection"
import { createIdentityReplica } from "../identity/identityReplicaStore"
import { exportIdentityRecoveryEvidence } from "../identity/identityRecoveryState"
import { approveRustyScope } from "./rustyEnrollment"
import { inventoryRustyObjects as inventoryBlindObjects, uploadRustyObject as uploadBlindObject, downloadRustyObject as downloadBlindObject } from "@meta-uber/mesh-replication/rusty-replica"
import { discoverBlindKeeper } from "./rustyHttp"
import { decodeBlindBytes, encryptBlindObject, decryptBlindObject, decryptPurposeBoundObject } from "@meta-uber/mesh-replication/rusty-replica"
import { prepareBlindCheckpoint, submitBlindCheckpoint } from "./blindCheckpoint"
import { ensureRustyPersonPolicy, readRustyManagementStatus, updateRustyManagementPolicy } from "./rustyManagementClient"
import { applyIdentityDeviceTransfer, createIdentityDeviceTransfer, readIdentityDeviceTransfer } from "../identity/identityDeviceTransfer"
import { exportIdentityDeviceExtensions } from "../identity/identityDeviceExtensions"
import * as identityTransfer from "../identity/identityDeviceTransfer"
import { createChatRecordFixture as createChatRecord } from "../../chat/records.testSupport"
import { readIdentityProfileQueue } from "../identity/identityProfileProjectionQueue"
import { identityProfileProjectionKey } from "../identity/identityProfileProjectionState"
import { saveIdentityPhoto } from "../identityPhoto"
import { identityProfileValue, readIdentityProfileState } from "../../domain/identityProfileState"
import { blake3HashFor, createBlobDescriptorFromId } from "@meta-uber/mesh-blob"
import { fetchWorkspaceAttachment } from "../../runtime/workspaceAttachmentDelivery"
import { recordGenesisAuthority } from "../../runtime/changeAuthorization"
import { rustyHash as blindHash, canonicalRustyJson as canonicalBlindJson } from "@meta-uber/mesh-replication/rusty-replica"
import { syncWorkspace } from "./workspaceSync"
import { commitAuthorizedCommand } from "../../runtime/workspaceLocalChange"
import { assertWorkspaceMirrorSnapshotConfirmed } from "../../runtime/browserWorkspaceEngine"
import { initializeWorkspaceEngine } from "../../runtime/workspaceEngineJournal"
import { storeAttachment, blobDescriptor } from "../../attachments"
import type { AttachmentCoverageStatus } from "./attachmentReplicationTypes"
import { writeArchiveBytes, readArchiveBytes, readArchiveIndex, type ArchiveObjectStore } from "@meta-uber/mesh-replication/history-archive"
import { openArchiveObject, type ArchiveEncryptionBinding } from "@meta-uber/mesh-replication/history-archive-crypto"
import { createArchiveRemote } from "@meta-uber/mesh-replication/history-archive-remote"
import { confirmArchiveCoverageSet, verifyCompleteArchiveCoverage } from "@meta-uber/mesh-replication/history-archive-coverage-set"
import type { HistoryPreparedObject } from "@meta-uber/mesh-replication/history-preparation-journal"
import { createDeviceAuthorizationRequest, createIdentityAuthorityView, createRecoverableIdentity, createDeviceRevocation,
  emptyIdentityProfileState, issueDeviceAuthorization, verifyDeviceCertificateChain, verifyEnvelope, verifyIdentityDeviceAuthority } from "@meta-uber/mesh-identity"
import { mergeIdentityAuthorityView } from "../identity/identityAuthorityStore"
import { createRustyIdentityProfileScopeFetcher, ensureRustyIdentityAuthorityPublished, ensureRustyWorkspaceScopeAuthority } from "./rustyIdentityTransport"
import { initializePersonalRootCatalog } from "../../statePersonalRoot"
import { peerStore } from "../peer/peerStore"
import { createWorkspaceHistoryPreparation } from "../../recovery/historyPreparationRepository"
import { readPublicBoardManagementState } from "../../public/publicationClient"
import { bootstrapConfirmedIdentityFixture as bootstrapIdentity, confirmIdentityAuthorityFixture } from "../identity/identityAuthority.testSupport"
import { publishRustyIdentityAuthorityView } from "@meta-uber/mesh-replication/rusty-identity-authority"
import { createRustyScopeEnrollmentClient, type RustyScopeEnrollmentJournal } from "@meta-uber/mesh-replication/rusty-scope-enrollment"
import { ReplicaEngine, emptyReplicaState } from "@meta-uber/mesh-replication/replica-engine"
import { publishRustyScopeAuthoritySnapshot, type ScopeAuthorityValidation } from "@meta-uber/mesh-replication/rusty-scope-authority"
import { registerRustyResourcePrincipalGrant, type RustyWorkspaceMembershipGrant } from "@meta-uber/mesh-replication/rusty-principal-grant"
import { meshRustRuntime } from "@meta-uber/mesh-replication/runtime"

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    callback ? callback() : (options as () => Promise<unknown>)() } })
})

let automergeReady: Promise<void> | undefined
function initializeNativeAutomerge(): Promise<void> {
  return automergeReady ??= readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
    .then(bytes => Automerge.initializeWasm(new Uint8Array(bytes)))
}

test("Given actual Rusty and an SDK authority snapshot missing serde defaults, when the owner reads a settled scope, then Rusty accepts the SDK hash and needs only one Identity status read", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("SDK Rusty contract owner")
  await initializePersonalRootCatalog(defaultStorage, profile)
  const service = await startRusty(profile)
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    await ensureRustyPersonPolicy(discovery, profile, true, { allowLegacyMigration: true })
    const workspaceId = crypto.randomUUID()
    const scopeId = `opaque-${crypto.randomUUID()}`
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile, false,
      { scopePurpose: "workspace" })
    await initializeNativeAutomerge()
    const doc = Automerge.from<WorkspaceDocumentV2>(createWorkspaceDoc(workspaceId, "SDK contract board", profile.identity.personId, "blank"))
    await recordGenesisAuthority(doc, profile)
    const stored = await peerStore.getWorkspaceAuthority(workspaceId)
    const full = (stored as { scopeAuthoritySnapshot?: { genesis?: unknown } } | null)?.scopeAuthoritySnapshot
    if (!full?.genesis) throw new Error("Workspace genesis authority was not persisted")
    const incomplete = { genesis: full.genesis }
    let authorityPuts = 0
    const dataRequests: string[] = []
    let updateIdentityOnScopeRead: (() => Promise<unknown>) | undefined
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      dataRequests.push(`${init?.method ?? "GET"} ${url.pathname}`)
      if (init?.method === "PUT" && url.pathname === `/v2/scopes/${scopeId}/authority`) authorityPuts += 1
      const response = await fetch(input, init)
      if (url.pathname === `/v2/scopes/${scopeId}/authority/status`) await updateIdentityOnScopeRead?.()
      return response
    }
    const connection = { ...access, workspaceId }
    const first = await ensureRustyWorkspaceScopeAuthority(profile, connection, incomplete, () => {}, fetcher)
    expect(first.receipt).toMatchObject({ payload: { kind: "rusty-scope-authority-receipt" } })
    expect(first.snapshot).toMatchObject({ grants: [], grantIssuers: [], revocations: [], controlTransfers: [], successionTransfers: [] })
    expect(authorityPuts).toBe(1)
    const second = await ensureRustyWorkspaceScopeAuthority(profile, connection, incomplete, () => {}, fetcher)
    expect(second.receipt).toBeUndefined()
    expect(authorityPuts).toBe(1)
    dataRequests.length = 0
    const scopeFetch = createRustyIdentityProfileScopeFetcher({ profile, access: connection, fetcher,
      workspace: { workspaceId, scopeAuthority: async () => full } })
    await expect(inventoryBlindObjects(connection, 0, scopeFetch)).resolves.toMatchObject({ objects: [], cursor: 0 })
    expect(dataRequests).toEqual([
      `GET /v2/identity/authority/${profile.identity.personId}/status`,
      `GET /v2/scopes/${scopeId}/authority/status`,
      `GET /v2/scopes/${scopeId}/objects`,
    ])

    const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))
    const deviceId = await blindHash(publicKey)
    const delegated = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, deviceId, toBase64Url(publicKey), await certHashDefault(profile.certificate))
    const certificates = [profile.certificate, delegated]
    const profileState = emptyIdentityProfileState(profile.identity.personId)
    const authority = await verifyIdentityDeviceAuthority(profile.identity, { certificates, revocations: [] })
    const revocation = await createDeviceRevocation(profile, authority, deviceId, profileState)
    const changedAuthority = await createIdentityAuthorityView(profile.identity, { certificates, revocations: [revocation] }, profileState)
    updateIdentityOnScopeRead = () => mergeIdentityAuthorityView(changedAuthority)
    dataRequests.length = 0
    await expect(inventoryBlindObjects(connection, 0, scopeFetch)).rejects.toThrow("Rusty Identity authority changed while signing")
    expect(dataRequests).not.toContain(`GET /v2/scopes/${scopeId}/objects`)
    updateIdentityOnScopeRead = undefined
    await expect(inventoryBlindObjects(connection, 0, scopeFetch)).resolves.toMatchObject({ objects: [], cursor: 0 })
    Automerge.free(doc)
  } finally {
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 45_000)

test("Given an unchanged grant from a former active same-person app device, when the current certified owner app registers it, then SDK and Rusty preserve write access under the current signer", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  resetIdentityStorageForTest()
  const owner = (await createRecoverableIdentity("better", "Native owner")).profile
  const formerApp = (await createRecoverableIdentity("better", "Former owner app")).profile
  const candidate = (await createRecoverableIdentity("better", "Current owner app")).profile
  const applicationOrigin = "https://boards.example"
  const challenge = "a".repeat(64)
  const expiresAt = Date.now() + 90_000
  const formerRequest = await createDeviceAuthorizationRequest(formerApp, { applicationOrigin, challenge, expiresAt })
  const formerCertificate = await issueDeviceAuthorization(owner, formerRequest, { applicationOrigin, challenge })
  const currentRequest = await createDeviceAuthorizationRequest(candidate, { applicationOrigin, challenge: "b".repeat(64), expiresAt })
  const currentCertificate = await issueDeviceAuthorization(owner, currentRequest, {
    applicationOrigin, challenge: "b".repeat(64),
  })
  const certificates = [owner.certificate, formerCertificate, currentCertificate]
  const authorityView = await createIdentityAuthorityView(owner.identity, { certificates, revocations: [] },
    emptyIdentityProfileState(owner.identity.personId))
  const service = await startRusty(owner)
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    const workspaceId = crypto.randomUUID()
    const scopeId = `scope-${crypto.randomUUID()}`
    const readToken = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    const writeToken = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId, readToken, writeToken }
    const signOwner = <T extends { kind: string }>(payload: T) => signEnvelope(owner.privateKeys.devicePrivateKey!, payload,
      owner.device.deviceId, "MATCH/1")
    await publishRustyIdentityAuthorityView({ ...access, identity: owner.identity, deviceId: owner.device.deviceId,
      devicePublicKey: owner.device.publicKey, view: authorityView, signAuthorization: signOwner })
    const enrollmentJournal = createMemoryEnrollmentJournal()
    const enrollment = createRustyScopeEnrollmentClient({ scopePurpose: "workspace", access,
      identity: owner.identity, deviceId: owner.device.deviceId, devicePublicKey: owner.device.publicKey,
      certificates: [owner.certificate], ensureCurrent: () => {}, getManagementCapability: async () => undefined,
      ensureManagementCurrent: () => {}, signAuthorization: payload => signOwner(payload), journal: enrollmentJournal })
    await enrollment.enroll({ allowLegacyUnmanagedScope: true })
    const scopeAuthoritySnapshot = { genesis: await signEnvelope(formerApp.privateKeys.devicePrivateKey!, {
      kind: "scope-genesis", version: 1, scopeId: workspaceId,
      creator: { personId: owner.identity.personId, publicKey: owner.identity.publicKey, certificates }, controlEpoch: 1,
    }, formerApp.device.deviceId, "MATCH/1"), grants: [], grantIssuers: [], revocations: [], controlTransfers: [], successionTransfers: [] }
    const validateSnapshot = (snapshot: unknown): ScopeAuthorityValidation => {
      const validated = meshRustRuntime().state.validateScopeAuthority(snapshot, Date.now()) as {
        scopeId: string; controller: { personId: string; publicKey: string }; controlEpoch: number
      }
      return { workspaceId: validated.scopeId, controllerPersonId: validated.controller.personId,
        controllerPublicKey: validated.controller.publicKey, controlEpoch: validated.controlEpoch, snapshot }
    }
    await publishRustyScopeAuthoritySnapshot({ ...access, workspaceId, identity: owner.identity, authorityView,
      deviceId: owner.device.deviceId, devicePublicKey: owner.device.publicKey, scopeAuthority: scopeAuthoritySnapshot,
      validateSnapshot, mergeSnapshots: (_current, incoming) => incoming, signAuthorization: signOwner })
    const recipient = (await createRecoverableIdentity("better", "Native editor")).profile
    const grantPayload = {
      kind: "workspace-grant", version: 1, grantId: crypto.randomUUID(), workspaceId,
      personId: recipient.identity.personId, role: "editor", accessEpoch: 7,
    } satisfies RustyWorkspaceMembershipGrant["payload"]
    const workspaceGrant = await signEnvelope(formerApp.privateKeys.devicePrivateKey!, grantPayload, formerApp.device.deviceId)
    const registered = await registerRustyResourcePrincipalGrant({ origin: access.origin, servicePublicKey: access.servicePublicKey,
      storageScopeId: access.scopeId, workspaceId, expectedScopeAuthoritySnapshot: scopeAuthoritySnapshot,
      identity: owner.identity, authorityView, deviceId: candidate.device.deviceId,
      devicePublicKey: candidate.device.publicKey, subjectIdentity: recipient.identity, workspaceGrant,
      readToken, writeToken, ensureCurrent: () => {}, validateSnapshot, signAuthorization: payload =>
        signEnvelope(candidate.privateKeys.devicePrivateKey!, payload, candidate.device.deviceId, "MATCH/1") })

    expect(registered.principalGrant.payload.workspaceGrant).toEqual(workspaceGrant)
    expect(registered.principalGrant.payload).toMatchObject({ ownerPersonId: owner.identity.personId,
      subjectPersonId: recipient.identity.personId, grantId: workspaceGrant.payload.grantId, policyEpoch: 7, actions: ["read", "write"] })
    expect(registered.principalGrant.signerKeyId).toBe(candidate.device.deviceId)
  } finally {
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 90_000)

test("Given an owner with Rusty credentials but no local workspace ledger, when its replica pulls, then read the signed Rusty ledger without control-plane writes", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("Remote workspace authority owner")
  const service = await startRusty(profile)
  const workspaceId = crypto.randomUUID()
  const access = { origin: service.origin, servicePublicKey: (await discoverBlindKeeper(service.origin)).servicePublicKey,
    scopeId: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
  try {
    access.policyRevision = await approveRustyScope(access, profile, false, { scopePurpose: "workspace" })
    const snapshot = {
      genesis: await signEnvelope(profile.privateKeys.devicePrivateKey!, {
        kind: "scope-genesis", version: 1, scopeId: workspaceId,
        creator: { personId: profile.identity.personId, publicKey: profile.identity.publicKey,
          certificates: [profile.certificate] }, controlEpoch: 1,
      }, profile.device.deviceId),
      grants: [], grantIssuers: [], revocations: [], controlTransfers: [], successionTransfers: [],
    }
    await ensureRustyWorkspaceScopeAuthority(profile, { ...access, workspaceId }, snapshot, () => {})
    expect(await peerStore.getWorkspaceAuthority(workspaceId)).toBeNull()
    expect(await peerStore.getWorkspaceCredential(workspaceId)).toBeNull()

    const config = { ...access, workspaceId, keyEpoch: 1,
      contentKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    await setReplicaPreference(profile.identity.personId, config)
    const selected = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === workspaceId)!
    const app = { getCurrentProfile: () => profile, readWorkspaceBytes: async () => new Uint8Array(),
      readWorkspaceDoc: async () => undefined, mergeAuthorizedWorkspace: async () => {}, causalReviewError: { value: undefined } }
    const requests: Array<{ method: string; path: string }> = []
    const nativeFetch = globalThis.fetch
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url)
      requests.push({ method: (init?.method ?? "GET").toUpperCase(), path: requestUrl.pathname })
      return nativeFetch(input, init)
    })

    await expect(syncWorkspace(app as never, selected, () => {}, { send: false })).resolves.toBe(true)
    expect(requests.some(request => request.method === "GET" &&
      request.path === `/v2/scopes/${encodeURIComponent(access.scopeId)}/authority/status`)).toBe(true)
    expect(requests.some(request => request.method === "GET" &&
      request.path === `/v2/scopes/${encodeURIComponent(access.scopeId)}/objects`)).toBe(true)
    expect(requests.filter(request => request.method === "PUT")).toEqual([])
    expect(await peerStore.getWorkspaceAuthority(workspaceId)).toMatchObject({ ownerPersonId: profile.identity.personId,
      scopeAuthoritySnapshot: snapshot })
    expect(await peerStore.getWorkspaceCredential(workspaceId)).toBeNull()

    resetIdentityStorageForTest()
    const reader = await bootstrapIdentity("Different workspace identity")
    expect(reader.identity.personId).not.toBe(profile.identity.personId)
    await setReplicaPreference(reader.identity.personId, config)
    const readerConfig = (await getReplicaConfigurations(reader.identity.personId)).find(value => value.workspaceId === workspaceId)!
    const readerApp = { ...app, getCurrentProfile: () => reader }
    requests.length = 0
    await expect(syncWorkspace(readerApp as never, readerConfig, () => {}, { send: false })).rejects.toThrow(/current Identity/u)
    expect(requests.some(request => request.path === `/v2/scopes/${encodeURIComponent(access.scopeId)}/objects`)).toBe(false)
    expect(requests.filter(request => request.method === "PUT")).toEqual([])
  } finally {
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 45_000)

afterEach(() => { resetIdentityStorageForTest(); vi.unstubAllGlobals() })

function createMemoryEnrollmentJournal(): RustyScopeEnrollmentJournal {
  const requests = new Map<string, string>()
  return {
    read: async binding => {
      const body = requests.get(binding.scopeId)
      return body === undefined ? undefined : { body }
    },
    prepare: async (binding, body) => { requests.set(binding.scopeId, body) },
    replace: async (binding, previousBody, nextBody) => {
      if (requests.get(binding.scopeId) !== previousBody) throw new Error("Enrollment retry journal changed")
      requests.set(binding.scopeId, nextBody)
    },
    complete: async (binding, body) => { requests.set(binding.scopeId, body) },
  }
}

async function unusedLoopbackPort(): Promise<number> {
  const listener = createServer()
  await new Promise<void>((resolveListen, reject) => {
    listener.once("error", reject)
    listener.listen(0, "127.0.0.1", () => resolveListen())
  })
  const address = listener.address()
  if (!address || typeof address === "string") throw new Error("Loopback listener did not expose a TCP port")
  const { port } = address
  await new Promise<void>((resolveClose, reject) => listener.close(error => error ? reject(error) : resolveClose()))
  return port
}

async function startRusty(profile: Awaited<ReturnType<typeof bootstrapIdentity>>,
  options: { port?: number; stateDirectory?: string; maxScopeBytes?: number } = {}) {
  const port = options.port ?? await unusedLoopbackPort()
  const stateDirectory = options.stateDirectory ?? await mkdtemp(resolve(tmpdir(), "tincanban-rusty-native-"))
  const origin = `http://127.0.0.1:${port}`
  const binary = resolve(process.cwd(), process.env.TINCANBAN_RUSTY_BINARY ?? "../mesh-lighthouse/target/debug/mesh-lighthouse")
  const child = spawn(binary, [stateDirectory, `127.0.0.1:${port}`], {
    env: {
      ...process.env,
      RUSTY_PUBLIC_ORIGIN: origin,
      RUSTY_LOG: "off",
      ...(options.maxScopeBytes === undefined ? {} : { RUSTY_MAX_SCOPE_BYTES: String(options.maxScopeBytes) }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  let spawnError: Error | undefined
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); output = output.slice(-8_000) })
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); output = output.slice(-8_000) })
  child.once("error", error => { spawnError = error })
  try {
    await waitForRusty(child, origin, () => output, () => spawnError)
    return { child, origin, stateDirectory, logs: () => output }
  } catch (error) {
    await stopRusty(child)
    if (!options.stateDirectory) await rm(stateDirectory, { recursive: true, force: true })
    throw error
  }
}

async function waitForRusty(child: ChildProcess, origin: string, output: () => string, spawnError: () => Error | undefined): Promise<void> {
  // The first health response hashes the complete cold debug executable.
  const startedAt = Date.now()
  const deadline = startedAt + 30_000
  let lastProbe = "No health probe completed"
  while (Date.now() < deadline) {
    if (spawnError()) throw new Error(`Unable to spawn Rusty: ${spawnError()?.message}`)
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Rusty exited during startup: ${output()}`)
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, deadline - Date.now()))) })
      if (response.ok) return
      lastProbe = `HTTP ${response.status} ${response.statusText}`.slice(0, 1_024)
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? `; cause: ${error.cause.name}: ${error.cause.message}` : ""
      lastProbe = `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}${cause}`.slice(0, 1_024)
    }
    await delay(Math.max(0, Math.min(40, deadline - Date.now())))
  }
  throw new Error(`Rusty did not become ready after ${Date.now() - startedAt}ms; last health probe: ${lastProbe}; child output: ${output()}`)
}

async function stopRusty(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  try { child.kill("SIGINT") } catch { /* Exit may race graceful shutdown. */ }
  if (!await waitForExit(child, 5_000)) {
    try { child.kill("SIGTERM") } catch { /* Escalate after the bounded grace period. */ }
    if (!await waitForExit(child, 2_000)) {
      try { child.kill("SIGKILL") } catch { /* Do not remove state unless exit is confirmed below. */ }
      if (!await waitForExit(child, 2_000)) throw new Error("Rusty process did not exit; preserving its state directory")
    }
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return new Promise(resolveExit => {
    const finish = (exited: boolean) => {
      clearTimeout(timer)
      child.removeListener("exit", onExit)
      resolveExit(exited)
    }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once("exit", onExit)
  })
}

test("Given original signed archive evidence and an uncertain upload, when Rusty and the sender restart, then a cold reader authenticates exact originals solely from encrypted archive storage", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  const profile = await bootstrapIdentity("Native archive owner")
  let service = await startRusty(profile)
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId: `archive-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile)
    const context = { workspaceId: crypto.randomUUID(), historyEpoch: 1, indexId: "original-proof-evidence" }
    const scope = { scopeId: access.scopeId, keyEpoch: 1, key: crypto.getRandomValues(new Uint8Array(32)) }
    await initializeNativeAutomerge()
    let sourceDoc = Automerge.from({ id: context.workspaceId, title: "Original basis" })
    sourceDoc = Automerge.change(sourceDoc, draft => { draft.title = "Signed pending original" })
    const originalChange = Automerge.getLastLocalChange(sourceDoc)!
    const decodedChange = Automerge.decodeChange(originalChange)
    expect(decodedChange.deps).toHaveLength(1)
    Automerge.free(sourceDoc)
    const signed = await signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "workspace-changes", version: 1,
      workspaceId: context.workspaceId, personId: profile.identity.personId, deviceId: profile.device.deviceId, hashes: [decodedChange.hash] }, profile.device.deviceId)
    const sentinel = "PRIVATE-ARCHIVE-ORIGINAL-SENTINEL-842903"
    const original = new TextEncoder().encode(JSON.stringify({ signed, changeBytes: toBase64Url(originalChange), identity: profile.identity, certificates: [profile.certificate],
      classification: { type: "pending", reason: "Original dependencies not available" },
      unknownExtension: sentinel + "x".repeat(3 * 256 * 1024 + 37) }, null, 2))
    const objects = new Map<string, Uint8Array>()
    const local: ArchiveObjectStore = { read: async id => objects.get(id), write: async (id, bytes) => { objects.set(id, bytes.slice()) } }
    function* chunks() { for (let offset = 0; offset < original.length; offset += 64 * 1024) yield original.subarray(offset, offset + 64 * 1024) }
    const reference = await writeArchiveBytes(context, chunks(), local)
    const parts = (await readArchiveIndex(context, reference.root, local)).entries
    expect(new Set(parts.map(entry => entry.objectId)).size).toBeLessThan(parts.length)
    const preparationIdentity = { transitionId: crypto.randomUUID(), personId: profile.identity.personId,
      workspaceId: context.workspaceId, historyEpoch: context.historyEpoch, previousBaselineId: null,
      sourceRevision: await blindHash(original), authorityRevision: await blindHash(new TextEncoder().encode(canonicalBlindJson({
        identity: profile.identity, certificates: [profile.certificate] }))),
      privateBinding: await blindHash(new TextEncoder().encode(canonicalBlindJson({ ...access, key: toBase64Url(scope.key) }))),
      storage: { origin: access.origin, scopeId: access.scopeId, policyRevision: access.policyRevision,
        servicePublicKey: access.servicePublicKey, keyEpoch: 1, keyDigest: await blindHash(scope.key) } }
    const journal = createWorkspaceHistoryPreparation(preparationIdentity, () => {})
    await journal.capture(chunks())
    const plan: HistoryPreparedObject[] = []
    const prepare = async (plainId: string, partIndex: number) => {
      const bytes = objects.get(plainId)!
      const binding: ArchiveEncryptionBinding = { ...context, objectId: plainId, objectKind: partIndex < 0 ? "page" : "part",
        partIndex: partIndex < 0 ? 0 : partIndex, partCount: partIndex < 0 ? 1 : reference.partCount }
      plan.push(await journal.stage(scope, binding, bytes))
    }
    const partIds = new Set(parts.map(entry => entry.objectId))
    for (const plainId of objects.keys()) if (!partIds.has(plainId)) await prepare(plainId, -1)
    for (const [index, entry] of parts.entries()) await prepare(entry.objectId, index)
    const rootBinding = plan.find(item => item.binding.objectId === reference.root.objectId && item.binding.objectKind === "page")!.binding
    expect((await journal.archive(rootBinding)).phase).toBe("archived")
    let loseReply = true
    const fetcher: typeof fetch = async (...args) => {
      const response = await fetch(...args)
      if (loseReply && args[1]?.method === "PUT" && response.ok) {
        loseReply = false; await response.body?.cancel(); throw new Error("Archive receipt reply lost")
      }
      return response
    }
    const source = createArchiveRemote(access, { fetch: fetcher, ensureCurrent: () => {} })
    await expect(journal.cover(source)).rejects.toThrow("Archive receipt reply lost")
    objects.clear()
    const port = Number(new URL(service.origin).port), directory = service.stateDirectory
    await stopRusty(service.child)
    service = await startRusty(profile, { port, stateDirectory: directory })
    const reopened = createWorkspaceHistoryPreparation(preparationIdentity, () => {})
    const recovered: HistoryPreparedObject[] = []
    for await (const item of reopened.objects()) recovered.push(item)
    expect([...recovered].sort((left, right) => left.index - right.index)).toEqual(plan)
    const retainedSource: Uint8Array[] = []
    for await (const part of await reopened.readSource()) retainedSource.push(part)
    expect(new Uint8Array(Buffer.concat(retainedSource))).toEqual(original)
    const resumed = createArchiveRemote(access, { fetch, ensureCurrent: () => {} })
    const noEncryption = vi.spyOn(crypto.subtle, "encrypt").mockRejectedValue(new Error("Re-encryption after restart forbidden"))
    let covered: Awaited<ReturnType<typeof reopened.cover>>
    try { covered = await reopened.cover(resumed); expect(noEncryption).not.toHaveBeenCalled() }
    finally { noEncryption.mockRestore() }
    expect(covered.phase).toBe("covered")
    const rootCiphertextId = covered.root!.ciphertextId
    const expectedSet = recovered.map(item => ({ objectId: item.sealed.ciphertextId, keyEpoch: 1 }))
      .sort((left, right) => left.objectId < right.objectId ? -1 : 1)
    const complete = covered.coverage!
    expect(complete.payload).toMatchObject({ objectCount: recovered.length, rootCovered: true })
    expect(await verifyCompleteArchiveCoverage(complete, access, rootCiphertextId, expectedSet)).toMatchObject({ objectCount: recovered.length })
    const subset = await confirmArchiveCoverageSet(access, rootCiphertextId, "native-archive-subset-0001",
      expectedSet.filter(entry => entry.objectId === rootCiphertextId), { ...resumed, ensureCurrent: () => {} })
    await expect(verifyCompleteArchiveCoverage(subset, access, rootCiphertextId, expectedSet)).rejects.toThrow()
    expect((await inventoryBlindObjects(access, 0)).objects).toEqual([])
    const downloads = vi.fn(fetch)
    const recipient = createArchiveRemote({ ...access, writeToken: "recipient-cannot-upload" }, { fetch: downloads, ensureCurrent: () => {} })
    const cold: ArchiveObjectStore = { write: async () => { throw new Error("Cold read tried publishing") }, read: async (id, maximum, binding) => {
      const item = recovered.find(value => value.binding.objectId === id && canonicalBlindJson(value.binding) === canonicalBlindJson({ ...binding, objectId: id }))!
      if (!item) throw new Error("Missing private archive locator")
      const ciphertext = await recipient.download(item.sealed.ciphertextId)
      const bytes = await openArchiveObject(scope, item.binding, item.sealed.ciphertextId, ciphertext)
      if (bytes.length > maximum) throw new Error("Archive read limit exceeded")
      return bytes
    } }
    const restoredParts: Uint8Array[] = []
    for await (const part of await readArchiveBytes(context, reference, cold)) restoredParts.push(part)
    const restored = new Uint8Array(restoredParts.reduce((sum, bytes) => sum + bytes.length, 0))
    let offset = 0
    for (const part of restoredParts) { restored.set(part, offset); offset += part.length }
    expect(restored).toEqual(original)
    expect(downloads).toHaveBeenCalledTimes(recovered.length)
    const retained = JSON.parse(new TextDecoder().decode(restored))
    const authorKey = await verifyDeviceCertificateChain(retained.identity, retained.signed.signerKeyId, retained.certificates)
    expect(await verifyEnvelope(retained.signed, authorKey)).toBe(true)
    expect(retained.signed).toEqual(signed)
    const retainedChange = Automerge.decodeChange(decodeBlindBytes(retained.changeBytes))
    expect(retained.signed.payload.hashes).toEqual([retainedChange.hash])
    expect(retainedChange.deps).toEqual(decodedChange.deps)
    expect(retained.classification.type).toBe("pending")
    const filenames = await readdir(resolve(directory, "scopes", access.scopeId, "archives"))
    expect(filenames).toHaveLength(recovered.length)
    for (const filename of filenames) {
      const persisted = await readFile(resolve(directory, "scopes", access.scopeId, "archives", filename), "utf8")
      expect(persisted).not.toContain(sentinel)
      expect(persisted).not.toContain(context.workspaceId)
      expect(persisted).not.toContain(access.readToken)
    }
  } finally {
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
    vi.unstubAllGlobals()
  }
}, 30_000)

test("Given an admitted owner board, when its archive is covered by Rusty, then a fresh reader discovers the signed locator and verifies the original item", async () => {
  resetIdentityStorageForTest()
  const { profileFromIdentitySeedForDevice } = await import("@meta-uber/mesh-identity")
  const worker = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(71), "Automation worker", new Uint8Array(32).fill(72))
  const profile = await bootstrapIdentity("Covered archive owner")
  const service = await startRusty(profile)
  try {
    await initializeNativeAutomerge()
    const { hydrate, resetStateForTest, useTincanban } = await import("../../state")
    resetStateForTest(); await hydrate()
    const app = useTincanban()
    await app.importWorkspaceAsNew(createWorkspaceDoc(crypto.randomUUID(), "Covered archive board", profile.identity.personId, "job-search"))
    const column = Object.values(app.getActiveDoc()!.entities).find(entity => entity.kind === "column" && entity.title === "Lead")!
    const itemId = crypto.randomUUID(), workspaceId = app.activeWorkspace.id
    await app.executeCommandAsync({ kind: "createItem", id: itemId, parentId: column.id, title: "Covered original" })
    const discovery = await discoverBlindKeeper(service.origin)
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId: `covered-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile, false, { scopePurpose: "workspace" })
    const config = { ...access, workspaceId, keyEpoch: 1, contentKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    await setReplicaPreference(profile.identity.personId, config)
    const { compactWorkspaceHistory } = await import("../../runtime/workspaceHistoryCompaction")
    const transitionId = crypto.randomUUID(), { readWorkspaceRevisionRecord } = await import("../../storageJournal")
    const before = await readWorkspaceRevisionRecord(workspaceId)
    let tamperedReceipt = false
    const corruptReceipt = async (input: string, init: RequestInit) => {
      const response = await fetch(input, init)
      if (!tamperedReceipt && input.includes("/archive-coverage/aggregate") && response.ok) {
        tamperedReceipt = true
        const value = await response.json() as { signature: string }
        value.signature = (value.signature[0] === "A" ? "B" : "A") + value.signature.slice(1)
        return Response.json(value)
      }
      return response
    }
    await expect(compactWorkspaceHistory({ workspaceId, profile, transitionId, ensureCurrent: () => {},
      publication: { config: reactive(config), fetch: corruptReceipt, ensureCurrent: async () => {} } })).rejects.toThrow(/signature/i)
    expect(tamperedReceipt).toBe(true)
    expect((await readWorkspaceRevisionRecord(workspaceId))?.revision).toBe(before?.revision)
    const result = await compactWorkspaceHistory({ workspaceId, profile, transitionId, ensureCurrent: () => {},
      publication: { config: reactive(config), fetch, ensureCurrent: async () => {} } })
    const { openBrowserWorkspaceEngine, workspaceMirrorScope } = await import("../../runtime/browserWorkspaceEngine")
    const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: profile.identity.personId,
      mirror: workspaceMirrorScope(config), rusty: { access: config, fetch }, assertActive: () => {}, notify: () => {},
      connect: async () => { throw new Error("Unexpected peer connection") }, handshake: () => undefined })
    if (!runtime) throw new Error("Workspace engine unavailable")
    const active = await runtime.activeArchive()
    expect(active?.route.baselineId).toBe(result.baselineId)
    const { createLocatedWorkspaceArchiveReader } = await import("@meta-uber/mesh-workspace")
    const remote = createArchiveRemote(config, { fetch, ensureCurrent: () => {} })
    const read = createLocatedWorkspaceArchiveReader({ baseline: active!.baseline,
      scope: { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key: decodeBlindBytes(config.contentKey) },
      locator: active!.route.locator, download: id => remote.download(id), ensureCurrent: () => {} })
    const entries = await runtime.archivedEntityChanges(active!.baseline, itemId, read, async () => {})
    expect(entries.some(entry => entry.metadata?.entityIds.includes(itemId))).toBe(true)
    const originals = await import("../../recovery/workspacePeerHistoryRecoveryObjects")
    const missingLocal = vi.spyOn(originals, "readPeerHistoryRecoveryObject").mockResolvedValue(undefined)
    try {
      const { createArchivedWorkspaceHistory } = await import("../workspaceArchivedEngine")
      const history = await createArchivedWorkspaceHistory(app, workspaceId, itemId)
      const page = await history.loadNext()
      expect(page.entries.some(entry => entry.entityIds.includes(itemId))).toBe(true)
      history.dispose()
    } finally { missingLocal.mockRestore() }
    const { exportApprovedAutomation } = await import("../automationActivation")
    const packet = JSON.parse(await exportApprovedAutomation(app, config, JSON.stringify({
      origin: "https://automation.example.test", integrationId: "native-archive-automation", definitionId: "native-archive-automation",
      personId: worker.identity.personId, identityPublicKey: worker.identity.publicKey, deviceId: worker.device.deviceId,
      devicePublicKey: worker.device.publicKey, deviceCertificate: worker.certificate,
    }))) as { initial: { history?: unknown } }
    const { parseOwnerHistorySnapshot } = await import("../../product-replica/ownerHistorySnapshot")
    const historySnapshot = parseOwnerHistorySnapshot(packet.initial.history)
    expect(historySnapshot.signedJson).toBe(active!.baseline.signed)
    expect(historySnapshot.document).toBe(active!.baseline.document)
    expect(historySnapshot.proofs.length).toBeGreaterThan(0)
    const testDirectory = await mkdtemp(resolve(tmpdir(), "archive-activation-"))
    try {
      const packetPath = resolve(testDirectory, "packet.json")
      await writeFile(packetPath, JSON.stringify(packet), { mode: 0o600 })
      const child = spawn(process.execPath, [resolve("workers/automation/node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.config.ts", "tests/archiveActivation.runtime.test.ts", "--testTimeout=120000"], {
        cwd: resolve("workers/automation"), env: { ...process.env, TINCANBAN_AUTOMATION_ARCHIVE_PACKET: packetPath },
        signal: AbortSignal.timeout(150_000), stdio: ["ignore", "pipe", "pipe"],
      })
      let output = ""
      child.stdout?.on("data", chunk => { output += String(chunk) })
      child.stderr?.on("data", chunk => { output += String(chunk) })
      const code = await new Promise<number | null>((done, fail) => { child.once("error", fail); child.once("exit", done) })
      if (code !== 0) throw new Error(`Workerd archive activation failed (${code}): ${output.slice(-8000)}`)
    } finally { await rm(testDirectory, { recursive: true, force: true }) }
    const removal = await import("./workspaceReplicaRemovalArchive")
    const capture = await removal.captureArchiveForReplicaRemoval({ app, config, ensureCurrent: () => {} })
    const recoveryId = crypto.randomUUID()
    await removal.retainArchiveBeforeReplicaRemoval({ app, config, capture, recoveryId, ensureCurrent: async () => {}, guard: () => {} })
    const { listRetainedWorkspaceRecoveryArchives } = await import("../../recovery/workspaceHistoryRecoveryArchives")
    const { listWorkspaceRecoveryObjectIndex } = await import("../../recovery/workspaceHistoryRecoveryObjects")
    expect((await listRetainedWorkspaceRecoveryArchives(profile.identity.personId, workspaceId, () => {}))
      .some(entry => entry.source.id === result.baselineId)).toBe(true)
    expect((await listWorkspaceRecoveryObjectIndex(profile.identity.personId, workspaceId, recoveryId, () => {}))?.objects.length).toBeGreaterThan(0)
    await expect(removal.retainArchiveBeforeReplicaRemoval({ app, config, capture: { ...capture, checkpointRevision: "stale" },
      recoveryId: crypto.randomUUID(), ensureCurrent: async () => {}, guard: () => {} })).rejects.toThrow()
    const tampered = { ...active!.route.locator, root: { ...active!.route.locator.root, ciphertextId: "A".repeat(43) } }
    const denied = createLocatedWorkspaceArchiveReader({ baseline: active!.baseline,
      scope: { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key: decodeBlindBytes(config.contentKey) },
      locator: tampered, download: id => remote.download(id), ensureCurrent: () => {} })
    await expect(runtime.archivedEntityChanges(active!.baseline, itemId, denied, async () => {})).rejects.toThrow()
    const secondItemId = crypto.randomUUID()
    await app.executeCommandAsync({ kind: "createItem", id: secondItemId, parentId: column.id, title: "Second generation" })
    const second = await compactWorkspaceHistory({ workspaceId, profile, transitionId: crypto.randomUUID(), ensureCurrent: () => {},
      publication: { config, fetch, ensureCurrent: async () => {} } })
    expect(second.baselineId).not.toBe(result.baselineId)
    const { removeWorkspaceReplica } = await import("./workspaceReplicaRemoval")
    const selected = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === workspaceId)!
    await removeWorkspaceReplica(app, selected, profile, () => {})
    expect((await getReplicaConfigurations(profile.identity.personId)).some(value => value.workspaceId === workspaceId)).toBe(false)
    const retainedAfterRemoval = await listRetainedWorkspaceRecoveryArchives(profile.identity.personId, workspaceId, () => {})
    expect(retainedAfterRemoval.some(entry => entry.source.id === result.baselineId)).toBe(true)
    expect(retainedAfterRemoval.some(entry => entry.source.id === second.baselineId)).toBe(true)
    await removeWorkspaceReplica(app, selected, profile, () => {})
    expect((await getReplicaConfigurations(profile.identity.personId)).some(value => value.workspaceId === workspaceId)).toBe(false)
  } finally { await stopRusty(service.child); await rm(service.stateDirectory, { recursive: true, force: true }); vi.unstubAllGlobals() }
}, 120_000)

test("Given a board with a legacy attachment and a missing current attachment, when ordinary replication runs, then it stores the board and backs up the current file once available", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("IDBKeyRange", IDBKeyRange)
  const profile = await bootstrapIdentity("Automatic attachment owner")
  const service = await startRusty(profile)
  let workspace: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    await initializeNativeAutomerge()
    const discovery = await discoverBlindKeeper(service.origin)
    const bytes = new Uint8Array(256 * 1024 + 19).fill(67)
    const descriptor = createBlobDescriptorFromId(`blake3:${blake3HashFor(bytes)}`, bytes.length, "automatic-private-file.txt", "text/plain")
    const seed = createWorkspaceDoc(crypto.randomUUID(), "Automatic files", profile.identity.personId, "blank")
    const board = Object.values(seed.entities).find(entity => entity.kind === "board")!
    seed.entities.file = { id: "file", kind: "document", title: "Automatic file", documentKind: "attachment", format: "file", content: null,
      placement: { parentId: board.id, rank: "0/1" }, archivedAt: null, createdAt: "2026-10-15T00:00:00Z", updatedAt: "2026-10-15T00:00:00Z",
      file: { blobId: descriptor.blobId, size: descriptor.size, mediaType: descriptor.mediaType, name: descriptor.name } }
    const legacy = { type: "blob" as const, sha256: await sha256Base64Url(bytes), byteLength: bytes.length,
      fileName: "legacy-file.txt", mimeType: "text/plain" }
    seed.entities.legacy = { ...seed.entities.file, id: "legacy", title: "Legacy file", file: legacy }
    workspace = Automerge.from(seed)
    const document = workspace
    const authorizations = await recordGenesisAuthority(document, profile)
    const engine = await initializeWorkspaceEngine(document, profile, authorizations)
    await defaultStorage.withWorkspaceTransaction(document.id, transaction =>
      transaction.commitWorkspace({ doc: document, bytes: Automerge.save(document), checkpoint: engine }))
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId: `auto-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile)
    const config = { ...access, workspaceId: document.id, keyEpoch: 1, contentKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    await setReplicaPreference(profile.identity.personId, config)
    const selected = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === document.id)!
    const app = { getCurrentProfile: () => profile, readWorkspaceDoc: async () => document,
      withWorkspaceDoc: async <T>(id: string, read: (doc: Automerge.Doc<WorkspaceDocumentV2>) => T | Promise<T>): Promise<T> => {
        if (id !== document.id) throw new Error("Unexpected native workspace read")
        return await read(document)
      },
      readWorkspaceBytes: async () => Automerge.save(document), mergeAuthorizedWorkspace: async () => {},
      causalReviewError: { value: undefined } }
    let states: AttachmentCoverageStatus[] = []
    const sync = () => syncWorkspace(app as never, selected, () => {},
      { send: true, reportCoverage: next => { states = next } })
    const fileCoverage = (name: string) => states.find(status => status.descriptor.name === name)
    await sync()
    await vi.waitFor(() => {
      expect(fileCoverage(descriptor.name)?.phase).toBe("incomplete")
      expect(fileCoverage(legacy.fileName)?.phase).toBe("unsupported")
    })
    const before = await defaultStorage.readWorkspaceRevision(document.id)
    const reference = await storeAttachment(new File([bytes], descriptor.name, { type: descriptor.mediaType }))
    expect(blobDescriptor(reference)).toEqual(descriptor)
    expect(await defaultStorage.readWorkspaceRevision(document.id)).toBe(before)

    const fetcher = globalThis.fetch
    let forgeReceipt = true, loseResponse = true
    const puts: string[] = []
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      const result = await fetcher(url, init)
      if (init?.method === "PUT" && String(url).includes("/blob-chunks/") && result.ok) {
        puts.push(String(url))
        if (forgeReceipt) {
          forgeReceipt = false
          const receipt = await result.json() as { signature: string }
          receipt.signature = (receipt.signature[0] === "A" ? "B" : "A") + receipt.signature.slice(1)
          return Response.json(receipt)
        }
        if (loseResponse) { loseResponse = false; throw new Error("Lost chunk receipt") }
      }
      return result
    })
    await sync()
    expect(forgeReceipt).toBe(false)
    expect(fileCoverage(descriptor.name)?.phase).not.toBe("complete")
    await vi.waitFor(async () => {
      await sync()
      expect(loseResponse).toBe(false)
    }, { timeout: 18_000, interval: 500 })
    await vi.waitFor(async () => {
      await sync()
      expect(fileCoverage(descriptor.name), `Rusty stored ${puts.length} chunk requests`)
        .toMatchObject({ phase: "complete", label: "Complete on Rusty" })
    }, { timeout: 18_000, interval: 500 })
    expect(new Set(puts).size).toBeLessThan(puts.length)
    expect(puts.every(url => !new URL(url).search)).toBe(true)
    await vi.waitFor(async () => expect(await sync()).toBe(true), { timeout: 18_000, interval: 500 })
    const { evaluateWorkspace } = await import("../../vendor/browser-policy/tincanban_browser_policy.js")
    const { BrowserWorkspaceRuntime } = await import("@meta-uber/mesh-workspace")
    const { workspaceMirrorScope } = await import("../../runtime/browserWorkspaceEngine")
    const { workspaceSyncAccess } = await import("./workspaceSyncAccess")
    const accessPort = await workspaceSyncAccess(app as never, selected, () => {})
    const savedEngine = await (await import("../../storageJournal")).readWorkspaceEngineCheckpoint(document.id)
    if (!savedEngine) throw new Error("Source checkpoint unavailable")
    const authority = JSON.parse(evaluateWorkspace(savedEngine.configuration, "null", savedEngine.bytes, '{"type":"inspectAuthority"}', Date.now())).authority
    const { currentOwner, currentEpoch, ...controls } = authority
    void currentEpoch
    const remoteDevice = (await createRecoverableIdentity("better", "Remote attachment device")).profile
    const recipientCertificate = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, remoteDevice.device.deviceId, remoteDevice.device.publicKey, await certHashDefault(profile.certificate))
    const remoteConfiguration = JSON.stringify({ ...JSON.parse(savedEngine.configuration), localDevice: recipientCertificate.payload.deviceId,
      mirror: workspaceMirrorScope(selected) })
    const empty = { ...controls, workspaceId: document.id, expectedCurrentOwner: currentOwner, document: [] }
    const opened = JSON.parse(evaluateWorkspace(remoteConfiguration, JSON.stringify({ empty }), undefined, '{"type":"inspect"}', Date.now()))
    if (opened.rejection) throw new Error(opened.rejection)
    let remoteRow = { revision: 1, bytes: opened.checkpoint as string, configuration: remoteConfiguration }
    const remote = new BrowserWorkspaceRuntime({ workspace: document.id, config: null, initialSnapshot: null,
      policy: { evaluateWorkspace }, storage: { async read() { return remoteRow }, async compareAndSet(revision, next) {
        if (remoteRow.revision !== revision) return false
        remoteRow = { ...remoteRow, revision: revision + 1, bytes: next }; return true
      } }, blobs: { async readRange() { return undefined }, async putStream() {} }, rusty: accessPort.rusty,
      handshake: () => undefined, connect: async () => { throw new Error("Unexpected peer connection") } })
    await accessPort.run(() => remote.syncMirror(false))
    expect((await remote.confirmedMirrorBlobs()).has(descriptor.blobId)).toBe(true)
    const sourceUnavailable = vi.fn(async () => { throw new Error("Source closed") })
    expect(await fetchWorkspaceAttachment(app as never, document.id, descriptor, () => {}, sourceUnavailable)).toEqual(bytes)
    expect(sourceUnavailable).not.toHaveBeenCalled()
    const saved = await defaultStorage.loadWorkspaceDoc(document.id)
    expect(saved?.heads).toEqual(Automerge.getHeads(document))
    expect(saved?.doc.entities.legacy).toMatchObject({ file: legacy })
    if (saved) Automerge.free(saved.doc)
    await approveRustyScope(access, profile, true)
    await expect(fetchWorkspaceAttachment(app as never, document.id, descriptor, () => {})).rejects.toThrow(/unavailable/i)
  } finally {
    await stopRusty(service.child)
    if (workspace) Automerge.free(workspace)
    await rm(service.stateDirectory, { recursive: true, force: true })
    vi.unstubAllGlobals()
  }
}, 30_000)

test("Given a native Rusty HTTP service, when the owner migrates, enrolls and checkpoints a scope, then clients verify signed policy revisions", async () => {
  resetIdentityStorageForTest()
  const profile = await bootstrapIdentity("Native Rusty owner")
  const process = await startRusty(profile)
  try {
    const discovery = await discoverBlindKeeper(process.origin)
    expect(discovery.scopeManagement).toBe(1)
    expect(discovery.snapshotCheckpoints).toBe(1)
    const binding = {
      origin: discovery.origin,
      servicePublicKey: discovery.servicePublicKey,
      resourceKind: "scope" as const,
      resourceId: `scope-${crypto.randomUUID()}`,
    }
    expect(decodeBlindBytes(binding.servicePublicKey)).toHaveLength(32)
    expect(binding.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(binding.resourceId).toMatch(/^[A-Za-z0-9_-]{1,128}$/)

    const initial = await readRustyManagementStatus(binding, profile)
    expect(initial).toMatchObject({ capability: null, revision: 0, migrationPending: false })
    const firstCapability = await updateRustyManagementPolicy(binding, profile, {
      operations: ["management.update", "scope.policy", "snapshot.checkpoint"],
      revokedDeviceIds: [],
    })
    expect(firstCapability.payload.revision).toBe(1)

    const access = {
      origin: binding.origin,
      servicePublicKey: binding.servicePublicKey,
      scopeId: binding.resourceId,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      policyRevision: 0,
    }
    access.policyRevision = await approveRustyScope(access, profile)
    expect(access.policyRevision).toBe(1)

    const contentKey = crypto.getRandomValues(new Uint8Array(32))
    const firstObject = await encryptBlindObject(access.scopeId, 1, contentKey, new TextEncoder().encode("admitted encrypted snapshot"))
    const uploadReceipt = await uploadBlindObject(access, firstObject)
    expect(uploadReceipt.payload.sequence).toBe(1)
    const inventory = await inventoryBlindObjects(access, 0)
    expect(inventory).toMatchObject({ cursor: 1, maxSequence: 1, objectCount: 1 })

    const checkpointObject = await encryptBlindObject(access.scopeId, 1, contentKey, new TextEncoder().encode("complete admitted checkpoint"))
    const checkpointRequest = await prepareBlindCheckpoint(access, checkpointObject, inventory.maxSequence ?? inventory.cursor, profile)
    expect(checkpointRequest.authorization.payload.managementRevision).toBe(1)
    const checkpointReceipt = await submitBlindCheckpoint(access, checkpointRequest)
    expect(checkpointReceipt.payload).toMatchObject({ sequence: 2, supersedesThrough: 1, policyRevision: 1 })
    // A reader may retain the valid inventory reply while another owner commits compaction.
    let progress = { ...emptyReplicaState<typeof firstObject>("interrupted-reader"), pending: {
      requestId: "uncertain-local-request", hash: "local-hash", bytes: 1, object: firstObject, observedSequence: 0,
    } }
    const original = structuredClone(progress)
    let staleInventory = true
    const admitted = vi.fn(async (object: typeof firstObject) => {
      expect(new TextDecoder().decode(await decryptBlindObject(object, access.scopeId, 1, contentKey)))
        .toBe("complete admitted checkpoint")
      return { hash: await blindHash(new TextEncoder().encode("complete admitted checkpoint")) }
    })
    const reader = new ReplicaEngine("interrupted-reader", {
      repository: { read: async () => structuredClone(progress), commit: async (expected, next) => {
        expect(expected).toBe(progress.generation)
        progress = structuredClone(next) as typeof progress
      } },
      content: { revision: async () => "local", capture: async () => { throw new Error("Preserve original outbox") },
        seal: async () => firstObject },
      transport: { inventory: async after => {
        if (staleInventory) { staleInventory = false; return inventory }
        return inventoryBlindObjects(access, after)
      }, download: id => downloadBlindObject(access, id), upload: async () => { throw new Error("Pull must not replace outbox") } },
      admit: admitted, verifyReceipt: async () => {}, guard: async () => {},
    })
    await expect(reader.pull()).rejects.toMatchObject({ status: 403, message: "Object unavailable" })
    expect(progress).toEqual(original)
    expect(admitted).not.toHaveBeenCalled()
    await expect(reader.pull()).resolves.toBe(true)
    expect(progress).toMatchObject({ cursor: 2, pending: original.pending, lastUploaded: "" })
    expect(admitted).toHaveBeenCalledOnce()
    const compactedInventory = await inventoryBlindObjects(access, 0)
    expect(compactedInventory).toMatchObject({ cursor: 2, maxSequence: 2, objectCount: 1 })

    const restrictedCapability = await updateRustyManagementPolicy(binding, profile, {
      operations: ["management.update", "scope.policy"],
      revokedDeviceIds: [],
    })
    expect(restrictedCapability.payload).toMatchObject({ revision: 2, operations: ["management.update", "scope.policy"] })
    const nextCheckpoint = await encryptBlindObject(access.scopeId, 1, contentKey, new TextEncoder().encode("checkpoint after removal"))
    await expect(prepareBlindCheckpoint(access, nextCheckpoint, compactedInventory.cursor, profile))
      .rejects.toThrow(/operation|authorize|rights/i)
  } finally {
    await stopRusty(process.child)
    await rm(process.stateDirectory, { recursive: true, force: true })
  }
}, 20_000)

test("Given an approved person policy, when Rusty restarts and an independent owner device creates a scope, then the browser client needs no primary device or its ancestry", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Person policy owner")
  let process = await startRusty(owner)
  try {
    const discovery = await discoverBlindKeeper(process.origin)
    expect(discovery.personManagement).toBe(1)
    const person = await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    expect(person?.payload.kind).toBe("rusty-person-management-capability")
    const port = Number(new URL(process.origin).port), stateDirectory = process.stateDirectory
    await stopRusty(process.child)
    process = await startRusty(owner, { port, stateDirectory })

    resetIdentityStorageForTest()
    const fresh = await bootstrapRawIdentity("Independent owner device")
    if (!owner.privateKeys.identityPrivateKey) throw new Error("Fixture owner has no root key")
    const certificate = await signEnvelope(owner.privateKeys.identityPrivateKey, { kind: "device-certificate" as const, version: 1 as const,
      personId: owner.identity.personId, deviceId: fresh.device.deviceId, devicePublicKey: fresh.device.publicKey,
      issuerCertificateHash: null, canEnrollDevices: true }, owner.identity.personId)
    await defaultProofStore.putCertificate(await certHashDefault(certificate), certificate)
    await adoptEnrolledIdentity(owner.identity, certificate)
    const independent = await bootstrapRawIdentity()
    expect(independent.privateKeys.identityPrivateKey).toBeUndefined()
    expect(independent.certificate.payload.issuerCertificateHash).toBeNull()
    await confirmIdentityAuthorityFixture(createPersonalRoot(independent, await certHashDefault(certificate)), [owner.certificate, certificate])
    const confirmed = await ensureRustyPersonPolicy(discovery, independent, true)
    expect(confirmed).toEqual(person)

    const binding = { origin: discovery.origin, servicePublicKey: discovery.servicePublicKey,
      resourceKind: "scope" as const, resourceId: `independent-${crypto.randomUUID()}` }
    const cap = await updateRustyManagementPolicy(binding, independent, { operations: ["management.update", "scope.policy", "snapshot.checkpoint"], revokedDeviceIds: [] })
    expect(cap.payload).toMatchObject({ resourceKind: "scope", resourceId: binding.resourceId, revision: 1 })
    const access = { origin: binding.origin, servicePublicKey: binding.servicePublicKey, scopeId: binding.resourceId,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 1 }
    expect(await approveRustyScope(access, independent)).toBe(1)
    expect(await inventoryBlindObjects(access, 0)).toMatchObject({ objects: [], cursor: 0 })
  } finally {
    await stopRusty(process.child)
    await rm(process.stateDirectory, { recursive: true, force: true })
  }
}, 20_000)

test("Given an encrypted Identity catalog on actual Rusty, when only learned global revocation advances, then publish that authority and keep later unchanged polls stable", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Authority catalog owner")
  await defaultStorage.savePersonalRoot(createPersonalRoot(owner, await certHashDefault(owner.certificate)))
  const remote = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])
  const remotePublicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", remote.publicKey)))
  const remoteDeviceId = await blindHash(new Uint8Array(await crypto.subtle.exportKey("raw", remote.publicKey)))
  const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
    owner.identity.personId, remoteDeviceId, remotePublicKey, await certHashDefault(owner.certificate))
  const certificates = [owner.certificate, certificate], profileState = emptyIdentityProfileState(owner.identity.personId)
  const authority = await verifyIdentityDeviceAuthority(owner.identity, { certificates, revocations: [] })
  await mergeIdentityAuthorityView(await createIdentityAuthorityView(owner.identity, { certificates, revocations: [] }, profileState))
  const service = await startRusty(owner)
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    const config = await ensureIdentityReplicaConnection(discovery, owner, () => {})
    const source = createIdentityReplica(config, owner, () => {})
    await source.push()
    const before = await inventoryBlindObjects(config, 0)
    const revocation = await createDeviceRevocation(owner, authority, remoteDeviceId, profileState)
    await mergeIdentityAuthorityView(await createIdentityAuthorityView(owner.identity, { certificates, revocations: [revocation] }, profileState))
    await source.push()
    const after = await inventoryBlindObjects(config, 0)
    expect(after.maxSequence).toBe(before.maxSequence! + 1)
    const latest = await downloadBlindObject(config, after.objects.at(-1)!.objectId)
    const plaintext = await decryptPurposeBoundObject(latest, { purpose: "identity-state", subjectId: owner.identity.personId,
      scopeId: config.scopeId, keyEpoch: config.keyEpoch }, decodeBlindBytes(config.contentKey))
    const record = JSON.parse(new TextDecoder().decode(plaintext)) as { payload: { state: { components: {
      identityAuthority: { value: { authorityView: { revocations: unknown[] } } }
    } } } }
    expect(record.payload.state.components.identityAuthority.value.authorityView.revocations).toContainEqual(revocation)
    await source.push()
    expect((await inventoryBlindObjects(config, 0)).maxSequence).toBe(after.maxSequence)
  } finally { await stopRusty(service.child); await rm(service.stateDirectory, { recursive: true, force: true }) }
}, 45_000)

test("Given eight Identity snapshots exhaust Rusty's quota, when a checkpoint reply is lost and Rusty restarts, then recover the pending upload and cold-restore the complete signed profile", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Identity checkpoint owner")
  let service = await startRusty(owner)
  const originalFetch = globalThis.fetch
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    const config = await ensureIdentityReplicaConnection(discovery, owner, () => {})
    const emptyRoot = createPersonalRoot(owner, await certHashDefault(owner.certificate))
    await defaultStorage.savePersonalRoot(emptyRoot)
    const photo = await saveIdentityPhoto(owner, "data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA")
    await createIdentityRecovery()
    const expectedRecovery = await exportIdentityRecoveryEvidence(owner.identity.personId)
    expect(expectedRecovery.envelopes).toHaveLength(1)
    const portable = await createIdentityDeviceTransfer((await defaultStorage.loadPersonalRoot())!, [owner.certificate])
    portable.components.futureSettings = { schema: "future-settings@1", required: false, value: { marker: "Retain opaque state" } }
    await applyIdentityDeviceTransfer(await readIdentityDeviceTransfer(portable, owner.identity.personId), () => {})
    const expectedExtensions = await exportIdentityDeviceExtensions(owner.identity.personId)
    const source = createIdentityReplica(config, owner, () => {})
    const workspaceIds: string[] = []
    for (let index = 0; index < 8; index++) {
      const root = (await defaultStorage.loadPersonalRoot())!
      const id = crypto.randomUUID()
      workspaceIds.push(id)
      registerWorkspaceInRoot(root, id, id, "genesis")
      await defaultStorage.savePersonalRoot(root)
      await source.push()
    }
    expect(await inventoryBlindObjects(config, 0)).toMatchObject({ objectCount: 8 })
    const objectsDirectory = resolve(service.stateDirectory, "scopes", config.scopeId, "objects")
    const stored = await Promise.all((await readdir(objectsDirectory)).map(name => readFile(resolve(objectsDirectory, name))))
    const maxScopeBytes = stored.reduce((total, bytes) => total + bytes.length, 1024)
    await stopRusty(service.child)
    service = await startRusty(owner, { port: Number(new URL(service.origin).port), stateDirectory: service.stateDirectory, maxScopeBytes })
    const expectedProfile = (await defaultStorage.loadPersonalRoot())!.profileState
    let checkpointAttempts = 0
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const response = await originalFetch(input, init)
      if (init?.method === "POST" && path.endsWith("/checkpoint")) {
        checkpointAttempts++
        if (checkpointAttempts === 1 && response.ok) throw new TypeError("Checkpoint reply lost")
      }
      return response
    })
    const root = (await defaultStorage.loadPersonalRoot())!
    const pendingWorkspace = crypto.randomUUID()
    workspaceIds.push(pendingWorkspace)
    registerWorkspaceInRoot(root, pendingWorkspace, pendingWorkspace, "genesis")
    await defaultStorage.savePersonalRoot(root)
    await expect(source.push()).rejects.toThrow("Storage capacity exceeded")
    const pending = (await getPrivateReplicaProgress(owner.identity.personId, config)).pending
    expect(pending).toBeDefined()
    await deleteLocal("tincanban.identity_recovery.v1")
    await deleteLocal(`tincanban.identity-recovery-evidence.v1.${owner.identity.personId}`)
    await createIdentityReplica(config, owner, () => {}, { includeRecoveryEvidence: false }).pull()
    expect((await getPrivateReplicaProgress(owner.identity.personId, config)).cursor).toBe(8)
    expect((await exportIdentityRecoveryEvidence(owner.identity.personId)).envelopes).toEqual([])
    await expect(source.sync()).rejects.toThrow("Checkpoint reply lost")
    expect(await exportIdentityRecoveryEvidence(owner.identity.personId)).toEqual(expectedRecovery)
    expect((await getPrivateReplicaProgress(owner.identity.personId, config)).pending).toEqual(pending)
    expect(await inventoryBlindObjects(config, 0)).toMatchObject({ objectCount: 1, maxSequence: 9 })
    vi.stubGlobal("fetch", originalFetch)
    await stopRusty(service.child)
    service = await startRusty(owner, { port: Number(new URL(service.origin).port), stateDirectory: service.stateDirectory, maxScopeBytes })
    await createIdentityReplica(config, owner, () => {}).sync()
    expect((await getPrivateReplicaProgress(owner.identity.personId, config)).pending).toBeUndefined()
    expect((await inventoryBlindObjects(config, 0)).objectCount).toBeLessThanOrEqual(2)
    const preferences = await exportPrivateReplicaState(owner.identity.personId)
    await deleteLocal(`tincanban.private-replica-state.v2.${owner.identity.personId}`)
    await receivePrivateReplicaState(owner.identity.personId, preferences)
    await defaultStorage.savePersonalRoot(emptyRoot)
    await deleteLocal(`tincanban.identity-device-extensions.v1.${owner.identity.personId}`)
    await deleteLocal(`tincanban.identity-recovery-evidence.v1.${owner.identity.personId}`)
    const restoredConfig = (await getIdentityReplicaConfigurations(owner.identity.personId))[0]!
    expect(await createIdentityReplica(restoredConfig, owner, () => {}).pull()).toBe(true)
    const restored = (await defaultStorage.loadPersonalRoot())!
    expect(restored.photo).toEqual(photo)
    expect(restored.profileState).toEqual(expectedProfile)
    expect(Object.keys(restored.workspaces).sort()).toEqual(workspaceIds.sort())
    expect(await exportIdentityDeviceExtensions(owner.identity.personId)).toEqual(expectedExtensions)
    expect(await exportIdentityRecoveryEvidence(owner.identity.personId)).toEqual(expectedRecovery)
  } finally {
    vi.stubGlobal("fetch", originalFetch)
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 60_000)

test("Given a cold enrolled device without its workspace, when its identity-scoped replica pulls from native Rusty, then restore photo, opaque components and original signed profiles without source capture", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Native Rusty identity owner")
  const process = await startRusty(owner)
  try {
    const discovery = await discoverBlindKeeper(process.origin)
    await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    const sourceConfig = await ensureIdentityReplicaConnection(discovery, owner, () => {})
    expect(sourceConfig).toMatchObject({ purpose: "identity", personId: owner.identity.personId, policyRevision: 1 })
    expect(await ensureIdentityReplicaConnection(discovery, owner, () => {})).toEqual(sourceConfig)

    const ownerRoot = createPersonalRoot(owner, await certHashDefault(owner.certificate))
    const unknownWorkspaceId = crypto.randomUUID()
    registerWorkspaceInRoot(ownerRoot, unknownWorkspaceId, unknownWorkspaceId, "genesis")
    const legacyPhoto = { avatarData: "data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA", changedAt: "2099-10-13T08:00:00.000Z" }
    ownerRoot.photo = legacyPhoto
    await defaultStorage.savePersonalRoot(ownerRoot)
    const olderRoot = structuredClone(ownerRoot)
    const latestPhoto = await saveIdentityPhoto(owner, legacyPhoto.avatarData)
    const sourceRoot = (await defaultStorage.loadPersonalRoot(ownerRoot.rootId))!
    const portable = await createIdentityDeviceTransfer(sourceRoot, [owner.certificate])
    const sourceProfileState = (portable.components.profileObservations.value as { observations: Array<{ profileState: unknown }> }).observations[0].profileState
    const signedSourceState = await readIdentityProfileState(sourceProfileState, owner.identity)
    expect(signedSourceState.operations).toHaveLength(1)
    expect(identityProfileValue(signedSourceState, "photo")).toMatchObject({ status: "value", values: [latestPhoto] })
    const extension = { schema: "future-native-settings@1", required: false, value: { marker: "private opaque native state" } }
    portable.components.futureSettings = extension
    const originalProfile = await createChatRecord(owner, [owner.certificate], { publicKey: owner.identity.publicKey,
      certificates: [owner.certificate] }, `${owner.identity.personId}:native-board`, "chat-profile", "Native profile", 3)
    const observations = portable.components.profileObservations.value.observations as unknown[]
    observations.push({ kind: "workspace-profile", workspaceId: unknownWorkspaceId, record: originalProfile })
    await applyIdentityDeviceTransfer(await readIdentityDeviceTransfer(portable, owner.identity.personId), () => {})
    const source = createIdentityReplica(sourceConfig, owner, () => {})
    expect(await source.sync()).toBe(true)

    const portablePreferences = await exportPrivateReplicaState(owner.identity.personId)
    const portableCapabilities = await new RustyManagementRepository(owner.identity.personId).export()
    expect(portablePreferences.entries[0].operations[0].config).toMatchObject({ purpose: "identity", personId: owner.identity.personId })
    expect(JSON.stringify(portablePreferences)).not.toContain('"progress"')

    resetIdentityStorageForTest()
    const temporaryRecipient = await bootstrapRawIdentity("Enrolled native recipient")
    const ownerCertificateHash = await certHashDefault(owner.certificate)
    const recipientCertificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
      owner.identity.personId, temporaryRecipient.device.deviceId, temporaryRecipient.device.publicKey, ownerCertificateHash)
    await defaultProofStore.putCertificate(ownerCertificateHash, owner.certificate)
    await defaultProofStore.putCertificate(await certHashDefault(recipientCertificate), recipientCertificate)
    await adoptEnrolledIdentity(owner.identity, recipientCertificate)
    const recipient = await bootstrapRawIdentity()
    expect(recipient.identity.personId).toBe(owner.identity.personId)
    expect(recipient.privateKeys.identityPrivateKey).toBeUndefined()
    await confirmIdentityAuthorityFixture(createPersonalRoot(recipient, await certHashDefault(recipientCertificate)), [owner.certificate, recipientCertificate])

    olderRoot.devices[recipient.device.deviceId] = { deviceId: recipient.device.deviceId, publicKey: recipient.device.publicKey,
      displayName: recipient.device.displayName, certificateHash: await certHashDefault(recipientCertificate), addedAt: "2026-10-14T07:00:00.000Z" }
    await defaultStorage.savePersonalRoot(olderRoot)
    await ensureRustyIdentityAuthorityPublished({ profile: recipient, access: sourceConfig })

    await deleteLocal(`tincanban.private-replica-state.v2.${owner.identity.personId}`)
    await deleteLocal(`tincanban.rusty-management.v1.${owner.identity.personId}`)
    await deleteLocal(`tincanban.identity-device-extensions.v1.${owner.identity.personId}`)
    await deleteLocal(identityProfileProjectionKey(owner.identity.personId))
    await receivePrivateReplicaState(owner.identity.personId, portablePreferences)
    await new RustyManagementRepository(owner.identity.personId).import(portableCapabilities)
    const selected = (await getIdentityReplicaConfigurations(owner.identity.personId))[0]
    expect(selected).toMatchObject({ purpose: "identity", personId: owner.identity.personId, cursor: 0, lastUploaded: "" })
    expect(await getPrivateReplicaProgress(owner.identity.personId, selected)).toMatchObject({ cursor: 0, generation: 0 })
    expect((await defaultStorage.loadPersonalRoot())?.photo).toEqual(olderRoot.photo)
    expect(await exportIdentityDeviceExtensions(owner.identity.personId)).toEqual({})
    expect(await readIdentityProfileQueue(owner.identity)).toEqual([])

    const sourceCapturePath = vi.spyOn(identityTransfer, "createIdentityDeviceTransfer").mockRejectedValue(new Error("source capture unavailable"))
    try {
      const recipientReplica = createIdentityReplica(selected, recipient, () => {})
      expect(await recipientReplica.pull()).toBe(true)
      expect(sourceCapturePath).not.toHaveBeenCalled()
    } finally { sourceCapturePath.mockRestore() }

    const pulledRoot = (await defaultStorage.loadPersonalRoot())!
    expect(pulledRoot.photo).toEqual(latestPhoto)
    const pulledState = await readIdentityProfileState(pulledRoot.profileState, owner.identity)
    expect(identityProfileValue(pulledState, "photo")).toMatchObject({ status: "value", values: [latestPhoto] })
    expect(pulledState.operations).toEqual(signedSourceState.operations)
    expect(await readIdentityProfileQueue(owner.identity)).toEqual([{ workspaceId: unknownWorkspaceId, record: originalProfile }])
    expect(await exportIdentityDeviceExtensions(owner.identity.personId)).toEqual({ preservedExtensions: {
      schema: "preserved-identity-components@1", required: false,
      value: { personId: owner.identity.personId, extensions: [{ name: "futureSettings", component: extension }] },
    } })
    expect(await getPrivateReplicaProgress(owner.identity.personId, (await getIdentityReplicaConfigurations(owner.identity.personId))[0]))
      .toMatchObject({ cursor: 1 })
    expect(recipient.privateKeys.identityPrivateKey).toBeUndefined()
  } finally {
    await stopRusty(process.child)
    await rm(process.stateDirectory, { recursive: true, force: true })
  }
}, 30_000)


test("Given existing person and scope policies but a cold local policy cache, when publication status and a checkpoint are requested, then reads create no policies and checkpoint authorization comes from current signed server state", async () => {
  resetIdentityStorageForTest()
  const owner = await bootstrapIdentity("Cold policy owner")
  await defaultStorage.savePersonalRoot(createPersonalRoot(owner, await certHashDefault(owner.certificate)))
  const service = await startRusty(owner)
  try {
    const discovery = await discoverBlindKeeper(service.origin)
    await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    const config = await ensureIdentityReplicaConnection(discovery, owner, () => {})
    await deleteLocal(`tincanban.rusty-management.v1.${owner.identity.personId}`)
    const originalFetch = globalThis.fetch
    const mutations: string[] = []
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT" && new URL(String(input)).pathname.startsWith("/v2/management/")) mutations.push(String(input))
      return originalFetch(input, init)
    })
    expect((await readPublicBoardManagementState({ origin: service.origin, boardId: "cold-policy-board", profile: owner })).availability).toBe("missing")
    expect(mutations).toEqual([])
    await readRustyManagementStatus({ origin: service.origin, servicePublicKey: discovery.servicePublicKey,
      resourceKind: "person", resourceId: owner.identity.personId }, owner)
    expect((await readPublicBoardManagementState({ origin: service.origin, boardId: "cold-policy-board", profile: owner })).availability).toBe("missing")
    expect(mutations).toEqual([])
    const object = await encryptBlindObject(config.scopeId, 1, crypto.getRandomValues(new Uint8Array(32)), new Uint8Array([1]))
    const request = await prepareBlindCheckpoint(config, object, 0, owner)
    expect(request.managementCapability?.payload.revision).toBe(1)
    expect((await submitBlindCheckpoint(config, request)).payload.sequence).toBe(1)
    expect(mutations).toEqual([])
  } finally {
    vi.unstubAllGlobals()
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 45_000)

test("Given an offline workspace change, when Rusty delivery fails and retries, then its checkpoint retains the edit without another object upload", async () => {
  const profile = await bootstrapIdentity("Offline workspace owner")
  const service = await startRusty(profile)
  let doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    await initializeNativeAutomerge()
    doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Offline change", profile.identity.personId, "blank"))
    const proof = await recordGenesisAuthority(doc, profile)
    const checkpoint = await initializeWorkspaceEngine(doc, profile, proof)
    await defaultStorage.withWorkspaceTransaction(doc.id, transaction => transaction.commitWorkspace({ doc: doc!, bytes: Automerge.save(doc!), checkpoint }))
    const discovery = await discoverBlindKeeper(service.origin)
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId: `retry-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile)
    const config = { ...access, workspaceId: doc.id, keyEpoch: 1, contentKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    await setReplicaPreference(profile.identity.personId, config)
    const selected = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === doc!.id)!
    const app = { getCurrentProfile: () => profile, ready: ref(true), docVersion: ref(0), activeWorkspace: { id: doc.id } }
    await expect(assertWorkspaceMirrorSnapshotConfirmed(selected)).rejects.toThrow(/not active/)
    const scope = effectScope()
    const controller = scope.run(() => useBlindReplication(app as never))!
    try {
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(selected)]?.phase).toBe("synced"), { timeout: 15_000 })
    await expect(assertWorkspaceMirrorSnapshotConfirmed(selected)).resolves.toBeUndefined()
    const edited = await defaultStorage.withWorkspaceTransaction(doc.id, transaction =>
      commitAuthorizedCommand(doc!, { kind: "renameWorkspace", title: "Offline edit" }, profile, transaction))
    Automerge.free(doc)
    doc = edited
    const originalFetch = globalThis.fetch
    let offline = true
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline && String(input).includes("/objects")) throw new Error("offline")
      return originalFetch(input, init)
    })
    await controller.syncWorkspace({ workspaceId: doc.id, changed: true })
    expect(controller.statuses.value[replicaKey(selected)]?.phase).toBe("error")
    offline = false
    const manual = controller.syncNow()
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(selected)]?.phase).toBe("synced"), { timeout: 15_000 })
    await manual
    const inventory = await inventoryBlindObjects(selected, 0)
    expect(inventory.objects.length).toBeGreaterThan(0)
    expect(await syncWorkspace(app as never, selected, () => {}, { send: true })).toBe(true)
    const repeated = await inventoryBlindObjects(selected, 0)
    expect(repeated.objects).toEqual(inventory.objects)
    const retained = await defaultStorage.loadWorkspaceDoc(doc.id)
    expect(retained?.doc.title).toBe("Offline edit")
    if (retained) Automerge.free(retained.doc)
    offline = true
    const secondEdit = await defaultStorage.withWorkspaceTransaction(doc.id, transaction =>
      commitAuthorizedCommand(doc!, { kind: "renameWorkspace", title: "Background retry" }, profile, transaction))
    Automerge.free(doc)
    doc = secondEdit
    await controller.syncWorkspace({ workspaceId: doc.id, changed: true })
    expect(controller.statuses.value[replicaKey(selected)]?.phase).toBe("error")
    offline = false
    await vi.waitFor(() => expect(controller.statuses.value[replicaKey(selected)]?.phase).toBe("synced"), { timeout: 15_000 })
    const afterPoll = await inventoryBlindObjects(selected, 0)
    expect(afterPoll.objects.length).toBeGreaterThan(repeated.objects.length)
    } finally { controller.dispose(); scope.stop() }
  } finally {
    if (doc) Automerge.free(doc)
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 45_000)

test("Given a credential rotation, when the fresh Rusty snapshot fails, then the transition stays pending until the real server confirms it", async () => {
  const profile = await bootstrapIdentity("Rotation owner")
  const service = await startRusty(profile)
  let doc: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    await initializeNativeAutomerge()
    doc = Automerge.from(createWorkspaceDoc(crypto.randomUUID(), "Rotation board", profile.identity.personId, "blank"))
    const proof = await recordGenesisAuthority(doc, profile)
    const checkpoint = await initializeWorkspaceEngine(doc, profile, proof)
    await defaultStorage.withWorkspaceTransaction(doc.id, transaction => transaction.commitWorkspace({ doc: doc!, bytes: Automerge.save(doc!), checkpoint }))
    const other = (await createRecoverableIdentity("better", "Other device")).profile
    const { registerDeviceInRoot } = await import("../../domain/personalRoot")
    const root = createPersonalRoot(profile, await certHashDefault(profile.certificate))
    const delegated = await createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, other.device.deviceId, other.device.publicKey, await certHashDefault(profile.certificate))
    registerDeviceInRoot(root, { ...other.device, certificateHash: await certHashDefault(delegated), addedAt: new Date().toISOString() })
    await defaultStorage.savePersonalRoot(root)
    await confirmIdentityAuthorityFixture(root, [profile.certificate, delegated])
    const discovery = await discoverBlindKeeper(service.origin)
    await ensureRustyPersonPolicy(discovery, profile, true, { allowLegacyMigration: true })
    const access = { origin: service.origin, servicePublicKey: discovery.servicePublicKey, scopeId: `rotate-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, profile, false, { scopePurpose: "workspace" })
    const config = { ...access, workspaceId: doc.id, keyEpoch: 1, contentKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), cursor: 0, lastUploaded: "" }
    await setReplicaPreference(profile.identity.personId, config)
    const selected = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === doc!.id)!
    const app = { getCurrentProfile: () => profile, readWorkspaceDoc: async () => doc,
      readWorkspaceSummary: async () => ({ id: doc!.id, ownerPersonId: profile.identity.personId }) }
    expect(await syncWorkspace(app as never, selected, () => {}, { send: true })).toBe(true)
    const { revokeRustyIdentityDevice } = await import("./rustyCredentialTransition")
    const { readCredentialTransitionJournal } = await import("./replicaCredentialTransitionJournal")
    const actualFetch = globalThis.fetch
    let blockSnapshot = true
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (blockSnapshot && init?.method === "PUT" && String(input).includes("/objects/")) throw new Error("fresh snapshot unavailable")
      return actualFetch(input, init)
    })
    await expect(revokeRustyIdentityDevice(app as never, service.origin, other.device.deviceId, () => {})).rejects.toThrow()
    const pending = await readCredentialTransitionJournal(profile, service.origin)
    expect(pending?.activated).toBeDefined()
    const rotated = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.workspaceId === doc!.id)!
    expect(rotated.keyEpoch).toBe(2)
    await expect(assertWorkspaceMirrorSnapshotConfirmed(rotated)).rejects.toThrow()
    blockSnapshot = false
    await revokeRustyIdentityDevice(app as never, service.origin, other.device.deviceId, () => {})
    await expect(assertWorkspaceMirrorSnapshotConfirmed(rotated)).resolves.toBeUndefined()
    expect(await readCredentialTransitionJournal(profile, service.origin)).toBeUndefined()
  } finally {
    if (doc) Automerge.free(doc)
    vi.unstubAllGlobals()
    await stopRusty(service.child)
    await rm(service.stateDirectory, { recursive: true, force: true })
  }
}, 90_000)
