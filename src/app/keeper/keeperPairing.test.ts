import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { BrowserIdentityStore } from "@meta-uber/mesh-identity"
import { bootstrapIdentity, canonicalizeJson, resetIdentityStorageForTest, sha256Base64Url, signEnvelope, verifyEnvelope, type LocalProfile } from "../../domain/identity"
import { defaultProofStore } from "../../domain/proofs"
import type { KeeperDiscovery } from "./keeperDiscovery"
import { getKeeperPairingStatusInfo } from "./keeperPairingWithdrawalApi"
const getKeeperPairingStatus = async (pairing: KeeperPairing) => (await getKeeperPairingStatusInfo(pairing)).status
import { disconnectKeeperIntegration, getKeeperIntegrationStatus, signKeeperControllerRequest, verifyKeeperServiceEnvelope, type KeeperPairing } from "./keeperPairing"

const domain = "MESH-LIGHTHOUSE/1"
const boards = [{ id: "board", title: "Board" }]
let owner: LocalProfile
let service: Awaited<ReturnType<BrowserIdentityStore["bootstrap"]>>
let discovery: KeeperDiscovery
let pairing: KeeperPairing
let fetchMock: MockInstance<typeof fetch>

async function envelope(kind: string, payload: Record<string, unknown> = {}) {
  const wirePayload = JSON.parse(JSON.stringify({ kind, ...payload })) as Record<string, unknown> & { kind: string }
  return signEnvelope(service.privateKeys.devicePrivateKey, wirePayload, service.device.deviceId, domain)
}
function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}
function pairingPayload(status = "pending") {
  return { pairingId: pairing.pairingId, integrationId: pairing.integrationId, transcriptHash: pairing.transcriptHash,
    serviceOrigin: discovery.origin, status }
}
function integrationPayload(operationId: unknown) {
  return { operationId, controllerPersonId: owner.identity.personId, controllerDeviceId: owner.device.deviceId,
    servicePersonId: discovery.personId, serviceDeviceId: discovery.deviceId, serviceOrigin: discovery.origin, revision: 2,
    integrations: [{ integrationId: "integration", revision: 2, policy: { futureBoards: false, baselineWorkspaceIds: ["board"] },
      scopes: [{ workspaceId: "board", grantEpoch: 1, state: "active", activationOperationId: "activation" }], tombstones: [], pendingOperation: null }] }
}

beforeEach(async () => {
  resetIdentityStorageForTest()
  owner = await bootstrapIdentity("Owner")
  service = await new BrowserIdentityStore({ storageKey: `keeper-test-${crypto.randomUUID()}` }).bootstrap("Keeper")
  discovery = { origin: "https://keeper.example", displayName: "Keeper", personId: service.identity.personId,
    publicKey: service.identity.publicKey, deviceId: service.device.deviceId, certificates: [service.certificate], fingerprint: "fingerprint",
    capabilities: { modes: ["replicate"], documentReplication: true, chatReplication: true, blobReplication: true, pairing: true } }
  pairing = { discovery, workspaces: boards, pairingId: "pairing", integrationId: "integration", operatorUrl: `${discovery.origin}/admin/`,
    transcriptHash: "transcript", challengeNonce: "nonce", comparisonCode: "123456", controllerFingerprint: "fingerprint",
    expiresAt: Math.floor(Date.now() / 1000) + 600, futureBoards: false, futureBoardBaselineIds: ["board"] }
  vi.spyOn(defaultProofStore, "listCertificates").mockResolvedValue([owner.certificate, service.certificate])
  fetchMock = vi.spyOn(globalThis, "fetch")
})
afterEach(() => vi.restoreAllMocks())

describe("keeper controller boundary", () => {
  it("signs service-bound requests with owner certificates and bounded timestamps", async () => {
    const request = await signKeeperControllerRequest(owner, discovery, "test-request", { version: 99, serviceOrigin: "https://attacker.example" })
    expect(request.certificates).toEqual([owner.certificate])
    expect(request.signed.payload).toMatchObject({ version: 1, protocolVersion: 1, serviceOrigin: discovery.origin, controllerPersonId: owner.identity.personId })
    expect(Number(request.signed.payload.expiresAt) - Number(request.signed.payload.issuedAt)).toBe(600)
    expect(await verifyEnvelope(request.signed, owner.certificate.payload.devicePublicKey, domain)).toBe(true)
  })
  it.each([{ issuedAt: 1, expiresAt: 1 }, { issuedAt: 1, expiresAt: 602 }, { issuedAt: 1.5, expiresAt: 2 }])("rejects invalid request lifetime %j", async body => {
    await expect(signKeeperControllerRequest(owner, discovery, "test", body)).rejects.toThrow("timestamps are invalid")
  })
  it("verifies actual service signature and rejects tampered payload", async () => {
    const signed = await envelope("challenge", { nonce: "nonce" })
    await expect(verifyKeeperServiceEnvelope(discovery, signed, "challenge")).resolves.toMatchObject({ nonce: "nonce" })
    signed.payload.nonce = "tampered"
    await expect(verifyKeeperServiceEnvelope(discovery, signed, "challenge")).rejects.toThrow("signature is invalid")
  })
  it.each([null, {}, { payload: { kind: "challenge" }, signerKeyId: "other", signature: "fake" }])("rejects malformed or foreign envelopes %j", async signed => {
    await expect(verifyKeeperServiceEnvelope(discovery, signed, "challenge")).rejects.toThrow(/invalid signed|advertised device/)
  })
  it("rejects wrong response kind and untrusted certificate chain", async () => {
    const signed = await envelope("challenge")
    await expect(verifyKeeperServiceEnvelope(discovery, signed, "other")).rejects.toThrow("advertised device")
    await expect(verifyKeeperServiceEnvelope({ ...discovery, certificates: [] }, signed, "challenge")).rejects.toThrow()
  })
})

describe("keeper pairing", () => {
  it.each(["pending", "approved", "rejected", "expired"])("accepts signed %s status", async status => {
    fetchMock.mockResolvedValue(reply(await envelope("keeper-pairing-status", pairingPayload(status))))
    await expect(getKeeperPairingStatus(pairing)).resolves.toBe(status)
  })
  it("rejects status from another integration", async () => {
    fetchMock.mockResolvedValue(reply(await envelope("keeper-pairing-status", { ...pairingPayload(), integrationId: "foreign" })))
    await expect(getKeeperPairingStatus(pairing)).rejects.toThrow("another pairing")
  })
  it.each([
    ["active", undefined, "omitted durable"],
    ["active", [{ workspaceId: "other", status: "active" }], "approved board set"],
    ["active", [{ workspaceId: "board", status: "pending" }], "before every"],
    ["provisioning", [{ workspaceId: "board", status: "pending", error: "join_failed", errorDetail: "Rejected snapshot" }], "Rejected snapshot"],
    ["provisioning", [{ workspaceId: "board", status: "pending", error: "runtime_unavailable" }], "runtime is unavailable"],
  ] as const)("rejects unsafe provisioning %s %j", async (status, scopes, error) => {
    fetchMock.mockResolvedValue(reply(await envelope("keeper-pairing-status", { ...pairingPayload(status), provisioning: scopes ? { scopes } : undefined })))
    await expect(getKeeperPairingStatus(pairing)).rejects.toThrow(error)
  })
  it("Given a durable active scope, when a positive grant epoch is confirmed, then activation succeeds", async () => {
    fetchMock.mockResolvedValue(reply(await envelope("keeper-pairing-status", { ...pairingPayload("active"),
      provisioning: { scopes: [{ workspaceId: "board", status: "active", grantEpoch: 2 }] } })))
    await expect(getKeeperPairingStatus(pairing)).resolves.toBe("active")
  })
  it("Given join failure without details, when provisioning is queried, then retry explains missing service evidence", async () => {
    fetchMock.mockResolvedValue(reply(await envelope("keeper-pairing-status", { ...pairingPayload("provisioning"),
      provisioning: { scopes: [{ workspaceId: "board", status: "pending", error: "join_failed" }] } })))
    await expect(getKeeperPairingStatus(pairing)).rejects.toThrow("No error detail")
  })
  it("Given an HTTP failure without a service message, when requesting status, then the response code is preserved", async () => {
    fetchMock.mockResolvedValue(reply({}, 502))
    await expect(getKeeperPairingStatus(pairing)).rejects.toThrow("502")
  })
  it.each([reply({ message: "service error" }, 400), reply(null), new Response("not-json")])("surfaces failed or invalid HTTP responses", async response => {
    fetchMock.mockResolvedValue(response)
    await expect(getKeeperPairingStatus(pairing)).rejects.toThrow(/service error|invalid pairing response/)
  })
})

describe("keeper integration confirmation", () => {
  async function statusReply(overrides: Record<string, unknown> = {}) {
    fetchMock.mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { signed: { payload: Record<string, unknown> } }
      return reply(await envelope("keeper-integration-status", { ...integrationPayload(request.signed.payload.operationId), ...overrides }))
    })
  }
  it("rejects replayed controller response", async () => {
    await statusReply({ operationId: "old-operation" })
    await expect(getKeeperIntegrationStatus(discovery)).rejects.toThrow("does not match this controller")
  })
  it("keeps unavailable status confirmation pending", async () => {
    fetchMock.mockResolvedValue(reply({}, 503))
    await expect(getKeeperIntegrationStatus(discovery)).rejects.toThrow("confirmation remains pending")
  })
})

describe("keeper removal receipts", () => {
  const scopes = [{ workspaceId: "board", expectedGrantEpoch: 1 }]
  async function removalReply(overrides: Record<string, unknown> = {}) {
    fetchMock.mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { signed: { payload: Record<string, unknown> } }
      const semantic = { ...request.signed.payload }
      delete semantic.controllerDeviceId
      delete semantic.issuedAt
      delete semantic.expiresAt
      const requestHash = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(semantic)))
      return reply(await envelope("keeper-integration-disconnect-receipt", { version: 1, integrationId: "integration", operationId: "remove",
        controllerPersonId: owner.identity.personId, servicePersonId: discovery.personId, serviceDeviceId: discovery.deviceId,
        serviceOrigin: discovery.origin, requestHash, revision: 3, status: "removed",
        scopes: [{ workspaceId: "board", grantEpoch: 1, state: "removed", cleanup: "complete" }], ...overrides }))
    })
  }
  it.each(["removed", "pending"])("accepts exact signed %s receipt", async status => {
    await removalReply({ status, scopes: [{ workspaceId: "board", grantEpoch: 1, state: status, cleanup: status === "removed" ? "complete" : "pending" }] })
    await expect(disconnectKeeperIntegration(discovery, "integration", 2, "remove", scopes)).resolves.toMatchObject({ status, revision: 3 })
  })
  it.each([
    [{ requestHash: "foreign" }, "different keeper removal"],
    [{ scopes: [] }, "exact requested boards"],
    [{ scopes: [{ workspaceId: "board", grantEpoch: 2, state: "removed", cleanup: "complete" }] }, "another grant generation"],
    [{ scopes: [{ workspaceId: "board", grantEpoch: 1, state: "removed", cleanup: "pending" }] }, "before every selected"],
    [{ scopes: [null] }, "malformed scope"],
  ] as const)("rejects unsafe removal receipt %j", async (overrides, error) => {
    await removalReply(overrides)
    await expect(disconnectKeeperIntegration(discovery, "integration", 2, "remove", scopes)).rejects.toThrow(error)
  })
  it("rejects invalid removal and changed persisted operation before HTTP", async () => {
    await expect(disconnectKeeperIntegration(discovery, "integration", 2, "remove", [])).rejects.toThrow("request is invalid")
    await expect(disconnectKeeperIntegration(discovery, "integration", 2, "remove", scopes, "foreign-hash")).rejects.toThrow("persisted operation")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
