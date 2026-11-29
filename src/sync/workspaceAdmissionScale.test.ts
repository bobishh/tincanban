import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import * as Automerge from "@automerge/automerge/slim"
import { WasmStateCore } from "@meta-uber/mesh-transport/wasm"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { profileFromIdentitySeedForDevice } from "@meta-uber/mesh-identity"
import { bootstrapIdentity } from "../domain/identity"
import { signEnvelope } from "../domain/identityCrypto"
import { createWorkspaceDoc } from "../test/boardFixture"
import type { WorkspaceChangeAuthorization, WorkspaceWriteAuthorityEvidence } from "../product-replica"
import { runWorkspaceAdmission, runWorkspaceInitialImport } from "./workspaceAdmissionClient"
import { importIncomingWorkspaceHistory, exportDocumentAuthorizationBundle, recordGenesisAuthority } from "./changeAuthorization"
import { WorkspaceStorage } from "../storage"
import { commitReceivedWorkspace } from "../stateIncomingWorkspace"
import { persistBackgroundScopeDocument } from "./workspaceSetLive"
import { clearMeshTrace, meshTraceSnapshot } from "./meshTrace"

beforeAll(async () => {
  await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm"))
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, operation: () => Promise<unknown>) => operation() } })
})
afterAll(() => vi.unstubAllGlobals())

it("Given saved checkpoints for 200 and 200,000 changes, when the same two edits arrive after reopening, then check only those edits", async () => {
  const profile = await bootstrapIdentity("Workspace owner")
  const { personId, publicKey } = profile.identity
  const { deviceId } = profile.device
  const certificates = [profile.certificate]
  const checked: number[] = []
  for (const prefixSize of [200, 200_000]) {
    const workspaceId = `admission-scale-${prefixSize}`
    const proof = async (hashes: string[]): Promise<WorkspaceChangeAuthorization> => ({
      signed: await signEnvelope(profile.privateKeys.devicePrivateKey,
        { kind: "workspace-changes", version: 1, workspaceId, hashes, personId, deviceId }, deviceId),
      certificates, publicKey, ownerCertificates: certificates, ownerPublicKey: publicKey,
    })
    let document = Automerge.from(createWorkspaceDoc(workspaceId, "Board", personId, "blank"))
    const storage = new WorkspaceStorage()
    try {
      const genesis = await recordGenesisAuthority(document, profile)
      const message = JSON.stringify({ kind: "workspace-change-metadata", version: 1, personId, deviceId })
      for (let i = 1; i < prefixSize; i++) document = Automerge.change(document, message, draft => { draft.title = `Prefix ${i}` })
      const prefixHeads = Automerge.getHeads(document)
      const hashes = Automerge.getChangesMetaSince(document, []).map(change => change.hash)
      const records = [...genesis]
      for (let i = 1; i < hashes.length; i += 100) records.push(await proof(hashes.slice(i, i + 100)))
      const { authority } = await exportDocumentAuthorizationBundle(document, profile)
      const prefix = await importIncomingWorkspaceHistory(document, { version: 1, authority, records })
      expect(prefix).toMatchObject({ pendingHashes: [], quarantinedHashes: [] })
      expect(prefix.admittedHashes).toHaveLength(prefixSize)
      expect(prefix.admissionCheckpoint?.admittedBase).toBeDefined()
      await storage.withWorkspaceTransaction(workspaceId, transaction => transaction.commitWorkspace(
        document, prefix.authorizedDocument, prefix.verifiedAuthorizations, undefined, {
          bytes: prefix.rawBytes, decisions: prefix.decisions, authorizationEvidence: prefix.authorizationEvidence,
          admissionCheckpoint: prefix.admissionCheckpoint,
        }))
      document = Automerge.change(document, message, draft => { draft.title = "First tail edit" })
      document = Automerge.change(document, message, draft => { draft.title = "Second tail edit" })
      const tail = await proof(Automerge.getChangesMetaSince(document, prefixHeads).map(change => change.hash))
      const reopened = new WorkspaceStorage()
      const fullAdmission = vi.spyOn(WasmStateCore, "evaluateCausalAdmission").mockImplementation(() => {
        throw new Error("Full admission ran with a saved checkpoint")
      })
      const append = vi.spyOn(WasmStateCore, "evaluateCausalAdmissionFromFrontier")
      try {
        const started = performance.now()
        const loaded = (await reopened.loadWorkspaceDoc(workspaceId))!
        expect(loaded.heads).toEqual(prefixHeads)
        Automerge.free(loaded.doc)
        const reopenedAt = performance.now()
        clearMeshTrace()
        await persistBackgroundScopeDocument({
          workspaceId, remoteDeviceId: "peer", peerHistoryGuard: async () => {},
          store: { commitReceivedWorkspace: (id, bytes, authorization, basis, ensureCurrent) =>
            commitReceivedWorkspace(id, bytes, authorization, reopened, basis, ensureCurrent) },
        } as Parameters<typeof persistBackgroundScopeDocument>[0], Automerge.save(document),
        { version: 1, authority, records: [tail] })
        const committedAt = performance.now()
        const profile = meshTraceSnapshot().find(event => event.event === "workspace.admission.profile")
        expect(fullAdmission).not.toHaveBeenCalled()
        expect(append).toHaveBeenCalledOnce()
        expect(append.mock.calls[0]?.[1]).toMatchObject({ records: [tail] })
        expect(profile).toMatchObject({ reusedChanges: prefixSize, evaluatedChanges: 2 })
        const committed = (await reopened.loadCausalEvidence(workspaceId))!
        expect(committed.admissionCheckpoint?.projectionHeads).toEqual(Automerge.getHeads(document))
        expect(committed.decisions).toHaveLength(prefixSize + 2)
        expect(committed.decisions.every(decision => decision.status.type === "admitted")).toBe(true)
        checked.push(profile!.evaluatedChanges as number)
        if (process.env.TINCANBAN_ADMISSION_TIMINGS) {
          const sync = meshTraceSnapshot().find(event => event.event === "workspace.sync.profile")
          console.info(JSON.stringify({ prefixSize, reopenMs: Math.round(reopenedAt - started),
            syncMs: Math.round(committedAt - reopenedAt), admission: profile, sync }))
        }
      } finally { append.mockRestore(); fullAdmission.mockRestore() }
    } finally {
      Automerge.free(document)
      await storage.purgeWorkspaceForTest(workspaceId)
    }
  }
  expect(checked).toEqual([2, 2])
}, 240_000)

it("Given a signed revocation on an earlier saved frontier, when authority changes, then recheck only the affected suffix", async () => {
  const { createWorkspaceDeviceRevocation } = await import("./meshRecords")
  const profile = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(92), "Workspace owner", new Uint8Array(32).fill(93))
  const { personId, publicKey } = profile.identity
  const { deviceId } = profile.device
  const certificates = [profile.certificate]
  const owner = { personId, publicKey, certificates }
  const authority: WorkspaceWriteAuthorityEvidence = { genesisOwner: owner, currentOwner: owner, genesisEpoch: 1, currentEpoch: 1,
    ownershipTransfers: [], successionClaims: [], revocations: [], deviceRevocations: [], departures: [] }
  const workspaceId = "admission-revocation-frontier"
  const message = JSON.stringify({ kind: "workspace-change-metadata", version: 1, personId, deviceId })
  let document = Automerge.from(createWorkspaceDoc(workspaceId, "Board", personId, "blank"))
  try {
    document = Automerge.change(document, message, draft => { draft.title = "Before revocation" })
    const boundary = Automerge.getHeads(document)
    document = Automerge.change(document, message, draft => { draft.title = "After revocation one" })
    document = Automerge.change(document, message, draft => { draft.title = "After revocation two" })
    const hashes = Automerge.getChangesMetaSince(document, []).map(change => change.hash)
    const signed = await signEnvelope(profile.privateKeys.devicePrivateKey,
      { kind: "workspace-changes" as const, version: 1 as const, workspaceId, hashes, personId, deviceId }, deviceId)
    const records = [{ signed, certificates, publicKey, ownerCertificates: certificates, ownerPublicKey: publicKey }]
    const source = { workspaceId, remote: Automerge.save(document), knownAuthority: authority, now: Date.now(),
      authorization: { version: 1 as const, authority, records } }
    const accepted = await runWorkspaceInitialImport(source)
    const revoked = await createWorkspaceDeviceRevocation(profile, workspaceId, personId, deviceId, boundary, certificates)
    const nextAuthority = { ...authority, deviceRevocations: [{ record: revoked.record, signer: revoked.authority }] }
    const full = vi.spyOn(WasmStateCore, "evaluateCausalAdmission")
    try {
      const result = await runWorkspaceAdmission({ ...source, authorization: { ...source.authorization, authority: nextAuthority },
        history: { kind: "admitted", base: { document: accepted.authorizedDocument, heads: accepted.authorizedHeads,
          decisions: accepted.decisions, records: accepted.verifiedAuthorizations, authorityIdentity: accepted.authorityIdentity! } } })
      expect(full).not.toHaveBeenCalled()
      expect(result.profile).toMatchObject({ reusedChanges: 2, evaluatedChanges: 2 })
      expect(result.authorizedHeads).toEqual(boundary)
    } finally { full.mockRestore() }
  } finally { Automerge.free(document) }
})
