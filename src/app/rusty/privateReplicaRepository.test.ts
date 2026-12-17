import { expect, it, vi } from "vitest"
import * as local from "../../localDb"
import type { LocalStatePlan } from "../../localDb"
import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import type { BlindReplicaConfig, IdentityReplicaConfig } from "../../product-replica/config"
import { exportPrivateReplicaState, getIdentityReplicaConfigurations, getPrivateReplicaProgress, getReplicaConfigurations,
  receivePrivateReplicaState, setReplicaPreference } from "./privateReplicaRepository"

const token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const config: BlindReplicaConfig = { origin: "https://rusty.example", workspaceId: "board", scopeId: token,
  readToken: token, writeToken: token, contentKey: token, servicePublicKey: token, policyRevision: 1,
  keyEpoch: 1, cursor: 19, lastUploaded: token }
const identityConfig = (personId: string): IdentityReplicaConfig => ({ purpose: "identity", personId,
  origin: "https://rusty.example", scopeId: "B".repeat(43), readToken: token, writeToken: token, contentKey: token,
  servicePublicKey: token, policyRevision: 1, keyEpoch: 1, cursor: 0, lastUploaded: "" })
const testKey = (fill: number) => encodeBlindBytes(new Uint8Array(32).fill(fill))

async function seedRotatedReplica() {
  const owner = crypto.randomUUID()
  const firstKey = testKey(1)
  const secondKey = testKey(2)
  const initial = { ...config, keyEpoch: 1, contentKey: firstKey }
  const rotated: BlindReplicaConfig = { ...initial, keyEpoch: 2, contentKey: secondKey,
    historicalContentKeys: { "1": firstKey } }
  await setReplicaPreference(owner, initial)
  await setReplicaPreference(owner, rotated)
  return { owner, initial, rotated, firstKey, secondKey }
}

function newerPrivateImport(wire: Awaited<ReturnType<typeof exportPrivateReplicaState>>, config: BlindReplicaConfig) {
  const incoming = structuredClone(wire) as typeof wire & { entries: Array<{ operations: Array<{ dot: { actorId: string; counter: number };
    context: Record<string, number>; config: BlindReplicaConfig | null }> }> }
  const operation = incoming.entries[0]!.operations[0]!
  const actor = operation.dot.actorId
  operation.context = structuredClone(incoming.clock)
  operation.dot.counter = (incoming.clock[actor] ?? 0) + 1
  incoming.clock[actor] = operation.dot.counter
  operation.config = { ...config, cursor: 0, lastUploaded: "" }
  return incoming
}

type UnsafeKeyChange = (value: BlindReplicaConfig, firstKey: string, otherKey: string) => BlindReplicaConfig
const unsafeKeyChanges: Array<[string, UnsafeKeyChange]> = [
  ["rolls the epoch back", (value, firstKey) => {
    const withoutHistory = { ...value }; delete withoutHistory.historicalContentKeys
    return { ...withoutHistory, keyEpoch: 1, contentKey: firstKey }
  }],
  ["changes the active key at the same epoch", (value, _firstKey, otherKey) => ({ ...value, contentKey: otherKey })],
  ["drops retained history", value => {
    const withoutHistory = { ...value }; delete withoutHistory.historicalContentKeys
    return withoutHistory
  }],
  ["changes a retained key", (value, _firstKey, otherKey) => ({ ...value, historicalContentKeys: { "1": otherKey } })],
]

it("Given same-person identity credentials, when stored and read, then keep them out of workspace configuration APIs and bind progress to identity purpose", async () => {
  const owner = "person-owner"
  const identity = identityConfig(owner)
  await setReplicaPreference(owner, config)
  await setReplicaPreference(owner, identity)
  const selectedIdentity = (await getIdentityReplicaConfigurations(owner))[0]!

  expect(await getReplicaConfigurations(owner)).toHaveLength(1)
  expect(await getReplicaConfigurations(owner)).not.toContainEqual(expect.objectContaining({ personId: owner }))
  expect(await getIdentityReplicaConfigurations(owner)).toEqual(expect.arrayContaining([expect.objectContaining({ personId: owner, purpose: "identity" })]))
  expect(await getPrivateReplicaProgress(owner, selectedIdentity)).toMatchObject({ binding: expect.any(String), cursor: 0 })
  expect(await exportPrivateReplicaState(owner).then(value => JSON.stringify(value))).toContain('"purpose":"identity"')
})

it("Given identity credentials belonging to another person, when setting or reading progress, then reject the mismatched subject", async () => {
  const owner = "person-owner"
  await expect(async () => setReplicaPreference(owner, identityConfig("person-other"))).rejects.toThrow(/identity/i)
  await setReplicaPreference(owner, identityConfig(owner))
  await expect(getPrivateReplicaProgress(owner, identityConfig("person-other"))).rejects.toThrow(/identity/i)
})

it("Given a same-resource key rotation, when saving locally or importing it, then retain each prior active key and keep policy-only changes key-stable", async () => {
  const owner = crypto.randomUUID()
  const firstKey = testKey(11)
  const secondKey = testKey(12)
  const thirdKey = testKey(13)
  const initial = { ...config, keyEpoch: 1, contentKey: firstKey }
  const rotated: BlindReplicaConfig = { ...initial, keyEpoch: 2, contentKey: secondKey,
    historicalContentKeys: { "1": firstKey } }
  await setReplicaPreference(owner, initial)
  await setReplicaPreference(owner, rotated)
  expect((await getReplicaConfigurations(owner))[0]).toMatchObject({ keyEpoch: 2, contentKey: secondKey,
    historicalContentKeys: { "1": firstKey } })

  const policyOnly = { ...rotated, policyRevision: 2 }
  await setReplicaPreference(owner, policyOnly)
  expect((await getReplicaConfigurations(owner))[0]).toMatchObject({ keyEpoch: 2, contentKey: secondKey,
    historicalContentKeys: { "1": firstKey } })

  const beforeImport = await exportPrivateReplicaState(owner)
  const next: BlindReplicaConfig = { ...policyOnly, keyEpoch: 3, contentKey: thirdKey,
    historicalContentKeys: { "1": firstKey, "2": secondKey } }
  await receivePrivateReplicaState(owner, newerPrivateImport(beforeImport, next))
  expect((await getReplicaConfigurations(owner))[0]).toMatchObject({ keyEpoch: 3, contentKey: thirdKey,
    historicalContentKeys: { "1": firstKey, "2": secondKey } })
})

it.each(unsafeKeyChanges)("Given installed access and a same-resource config that %s, when setting it locally, then reject without changing exact bytes or exported state", async (_name, mutate) => {
  const { owner, firstKey, rotated } = await seedRotatedReplica()
  const stateKey = `tincanban.private-replica-state.v2.${owner}`
  const beforeBytes = await local.readLocal(stateKey)
  const beforeExport = await exportPrivateReplicaState(owner)
  const candidate = mutate(rotated, firstKey, testKey(21))

  await expect(setReplicaPreference(owner, candidate)).rejects.toThrow(/key|epoch|history|rotation/i)

  expect(await local.readLocal(stateKey)).toBe(beforeBytes)
  expect(await exportPrivateReplicaState(owner)).toEqual(beforeExport)
})

it.each(unsafeKeyChanges)("Given installed access and an imported config that %s, when the causally newer private state arrives, then reject without changing exact bytes or exported state", async (_name, mutate) => {
  const { owner, firstKey, rotated } = await seedRotatedReplica()
  const stateKey = `tincanban.private-replica-state.v2.${owner}`
  const beforeBytes = await local.readLocal(stateKey)
  const beforeExport = await exportPrivateReplicaState(owner)
  const candidate = mutate(rotated, firstKey, testKey(31))
  const incoming = newerPrivateImport(beforeExport, candidate)

  await expect(receivePrivateReplicaState(owner, incoming)).rejects.toThrow(/key|epoch|history|rotation/i)

  expect(await local.readLocal(stateKey)).toBe(beforeBytes)
  expect(await exportPrivateReplicaState(owner)).toEqual(beforeExport)
})

it("Given a failed atomic preference transaction, when reconnecting the repository, then retain the previous complete state", async () => {
  const owner = crypto.randomUUID()
  await setReplicaPreference(owner, config)
  const before = await exportPrivateReplicaState(owner)
  const failure = vi.spyOn(local, "compareAndSwapLocal").mockRejectedValueOnce(new Error("Private-state transaction aborted"))
  try { await expect(setReplicaPreference(owner, { ...config, policyRevision: 2 })).rejects.toThrow("transaction aborted") }
  finally { failure.mockRestore() }
  expect(await exportPrivateReplicaState(owner)).toEqual(before)
  expect((await getReplicaConfigurations(owner))[0].policyRevision).toBe(1)
})

it("Given an incoming private replica state for another person, when planning import, then reject before reading local records", async () => {
  const owner = crypto.randomUUID()
  const other = crypto.randomUUID()
  const incoming = { version: 3 as const, personId: other, clock: {}, entries: [] }
  const read = vi.spyOn(local, "readLocal")
  await expect((await import("./privateReplicaRepository") as unknown as {
    planPrivateReplicaImport(owner: string, incoming: unknown): Promise<LocalStatePlan>
  }).planPrivateReplicaImport(owner, incoming)).rejects.toThrow(/identity mismatch/i)
  expect(read).not.toHaveBeenCalled()
})
