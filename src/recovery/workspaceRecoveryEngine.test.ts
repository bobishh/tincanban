import { readFile } from "node:fs/promises"
import * as Automerge from "@automerge/automerge/slim"
import { beforeAll, expect, it } from "vitest"
import { bootstrapIdentity, signEnvelope } from "../domain/identity"
import { createWorkspaceDoc } from "../test/boardFixture"
import { recoverWorkspaceEngine, recoverWorkspaceEvidence } from "./workspaceRecoveryEngine"
import { evaluateWorkspaceCheckpoint } from "../runtime/workspaceEnginePolicy"

beforeAll(async () => { await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")) })

it("Given original signed history, when recovery is retried after missing proof, then the engine admits the original document", async () => {
  const profile = await bootstrapIdentity("Owner")
  const doc = Automerge.from(createWorkspaceDoc("board", "Original", profile.identity.personId, "blank"))
  try {
    const owner = { personId: profile.identity.personId, publicKey: profile.identity.publicKey, certificates: [profile.certificate] }
    const hashes = Automerge.getChangesMetaSince(doc, []).map(change => change.hash)
    const deviceId = profile.device.deviceId
    const signed = await signEnvelope(profile.privateKeys.devicePrivateKey, { kind: "workspace-changes" as const, version: 1 as const,
      workspaceId: "board", hashes, personId: owner.personId, deviceId }, deviceId)
    const authority = { genesisOwner: owner, currentOwner: owner, genesisEpoch: 1, currentEpoch: 1,
      ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
    const input = { workspaceId: "board", bytes: Automerge.save(doc), authority,
      profile: { identity: profile.identity, certificate: profile.certificate }, proofs: [{ signed, publicKey: owner.publicKey, certificates: owner.certificates }], baselines: [] }
    expect(() => recoverWorkspaceEngine({ ...input, proofs: [] })).toThrow()
    const result = recoverWorkspaceEngine(input)
    const recovered = Automerge.load<{ title: string }>(result.document)
    try { expect(recovered.title).toBe("Original") } finally { Automerge.free(recovered) }
    const decoded = { journal: { snapshots: [{ id: "board", value: { id: "board", workspaceId: "board", bytes: input.bytes, savedAt: "2026-01-01T00:00:00Z" } }], receivedBaselines: [] },
      auxiliary: new Map<string, unknown>([["workspace-source/raw", input.bytes], ["workspace-control/access", { authorization: { version: 1, records: input.proofs, authority } }]]) }
    expect(() => recoverWorkspaceEvidence({ ...input, decoded: { ...decoded, journal: { ...decoded.journal, snapshots: [] } } })).toThrow(/snapshot/)
    expect(() => recoverWorkspaceEvidence({ ...input, authority: { ...authority, genesisOwner: { ...owner, personId: "other" } }, decoded })).toThrow(/genesis/)
    const fromEvidence = recoverWorkspaceEvidence({ ...input, decoded })
    expect(fromEvidence.document).toEqual(result.document)
    const ownerPlan = evaluateWorkspaceCheckpoint(result.configuration, null, result.checkpoint,
      { type: "planRecoveryAuthority", workspaceId: "board", identity: profile.identity, certificates: [profile.certificate], credential: null }) as unknown as { recoveryAuthority?: { kind: string; workspaceId: string } }
    expect(ownerPlan.recoveryAuthority).toMatchObject({ kind: "local-owner", workspaceId: "board" })
    expect(() => evaluateWorkspaceCheckpoint(result.configuration, null, result.checkpoint,
      { type: "planRecoveryAuthority", workspaceId: "different-board", identity: profile.identity, certificates: [profile.certificate], credential: null })).toThrow()
    expect(input.bytes).toEqual(Automerge.save(doc))
  } finally { Automerge.free(doc) }
})
