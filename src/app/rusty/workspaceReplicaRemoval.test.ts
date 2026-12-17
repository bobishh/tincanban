import { expect, it, vi } from "vitest"
import type { BlindReplicaConfig } from "../../product-replica/config"
import { removeWorkspaceReplica } from "./workspaceReplicaRemoval"

const ports = vi.hoisted(() => ({
  admission: vi.fn(async () => ({ revision: "revision-1", authorityFingerprint: "authority-1" })),
  full: vi.fn(async () => ({ revision: "revision-1", workspaceEngine: { authorityFingerprint: "authority-1" } })),
  capture: vi.fn(async () => ({ checkpointRevision: "revision-1", authorityFingerprint: "authority-1", activeArchive: { route: "locator-1" } })),
  verify: vi.fn<(input: unknown) => Promise<void>>().mockResolvedValue(undefined),
  retain: vi.fn<(input: unknown) => Promise<void>>().mockResolvedValue(undefined),
  revoke: vi.fn(async (config: unknown, profile: unknown, revoked: boolean, options: { confirmed: (receipt: unknown) => Promise<void> }) => {
    void config; void profile; void revoked; await options.confirmed({}); return 2
  }),
  preference: vi.fn<(owner: string, value: BlindReplicaConfig, removed?: boolean) => Promise<void>>().mockResolvedValue(undefined),
  configurations: vi.fn(async () => [] as BlindReplicaConfig[]),
}))
vi.mock("./workspaceReplicaRemovalArchive", () => ({ captureArchiveForReplicaRemoval: ports.capture, retainArchiveBeforeReplicaRemoval: ports.retain, verifyRetainedArchiveBeforeReplicaRemoval: ports.verify }))
vi.mock("../../storageJournal", () => ({ readWorkspaceRevisionRecord: ports.full, readWorkspaceAdmission: ports.admission }))
vi.mock("./replicaCredentialFreezeState", () => ({ assertReplicaCredentialsUnfrozen: vi.fn(async () => {}) }))
vi.mock("./rustyEnrollment", () => ({ approveRustyScope: ports.revoke }))
vi.mock("../identity/identityDevicePreferences", () => ({ recordReplicaPreference: ports.preference }))
vi.mock("./privateReplicaRepository", () => ({ getReplicaConfigurations: ports.configurations }))

it("retains the pinned archive before revoke, and retries an interrupted fetch without repeating revoke", async () => {
  const config = { purpose: "workspace", workspaceId: crypto.randomUUID(), origin: "https://rusty.example", scopeId: "scope",
    keyEpoch: 1, policyRevision: 1, servicePublicKey: "service", readToken: "read", writeToken: "write", contentKey: "key",
    cursor: 0, lastUploaded: "" } as unknown as BlindReplicaConfig
  const profile = { identity: { personId: "person" }, device: { deviceId: "device" }, certificate: { signature: "signature" } } as never
  ports.configurations.mockResolvedValue([config])
  ports.preference.mockImplementation(async (_owner, value, removed) => { ports.configurations.mockResolvedValue(removed ? [] : [value]) })
  ports.retain.mockRejectedValueOnce(new Error("archive fetch interrupted")).mockResolvedValue(undefined)
  const app = { getCurrentProfile: () => profile } as never
  await expect(removeWorkspaceReplica(app, config, profile, () => {})).rejects.toThrow("archive fetch interrupted")
  expect(ports.revoke).not.toHaveBeenCalled()
  ports.admission.mockResolvedValueOnce({ revision: "changed", authorityFingerprint: "authority-1" })
  await expect(removeWorkspaceReplica(app, { ...config, removalPending: true }, profile, () => {})).rejects.toThrow("checkpoint changed")
  expect(ports.revoke).not.toHaveBeenCalled()
  expect(ports.full).not.toHaveBeenCalled()
  ports.revoke.mockImplementationOnce(async (_config, _profile, _revoked, options) => { await options.confirmed({}); throw new Error("response lost after confirmation") })
  await expect(removeWorkspaceReplica(app, { ...config, removalPending: true }, profile, () => {})).rejects.toThrow("response lost after confirmation")
  expect(ports.capture).toHaveBeenCalledTimes(1)
  expect(ports.retain).toHaveBeenCalledTimes(2)
  expect(ports.revoke).toHaveBeenCalledTimes(1)
  expect(ports.retain.mock.invocationCallOrder[1]).toBeLessThan(ports.revoke.mock.invocationCallOrder[0]!)
  await removeWorkspaceReplica(app, { ...config, removalPending: true }, profile, () => {})
  expect(ports.revoke).toHaveBeenCalledTimes(1)
  expect(ports.verify).toHaveBeenCalledTimes(1)
  expect(ports.verify.mock.invocationCallOrder[0]).toBeGreaterThan(ports.revoke.mock.invocationCallOrder[0]!)
})
