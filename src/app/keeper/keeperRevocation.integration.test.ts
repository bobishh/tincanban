import "fake-indexeddb/auto"
import { readFile } from "node:fs/promises"
import { beforeAll, expect, it, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { createPeerAdvertisement, workspacePeerCapabilities } from "@meta-uber/mesh-workspace"
import { initializeAutomerge } from "../../crdt"
import { bootstrapIdentity, clearInMemoryProfileForReloadTest, resetIdentityStorageForTest } from "../../domain/identity"
import { createWorkspaceGrant } from "../../domain/proofs"
import { readLocal, writeLocal } from "../../localDb"
import { defaultStorage } from "../../storage"
import { hydrate, resetStateForTest, useTincanban } from "../../state"
import { openBrowserWorkspaceEngine } from "../../runtime/browserWorkspaceEngine"
import { openWorkspaceJournal, readWorkspaceAdmission, readWorkspaceRevisionRecord } from "../../storageJournal"
import { evaluateWorkspaceCheckpoint, workspaceCheckpointProjection } from "../../runtime/workspaceEnginePolicy"
import { localWorkspaceAdmissionAuthority } from "../../runtime/changeAuthorization"
import { persistRuntimeCheckpoint } from "../../runtime/workspaceCommit"
import { peerStore } from "../peer/peerStore"
import { revokeWorkspaceParticipant } from "../peer/workspaceOwnerRevocation"

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, options: unknown, callback?: () => Promise<unknown>) =>
    (callback ?? options as () => Promise<unknown>)() } })
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given quarantined history and an admitted keeper grant without a peer row, when revocation retries, then sign only admitted heads", async () => {
  resetIdentityStorageForTest(); resetStateForTest()
  const owner = await bootstrapIdentity("Owner")
  await hydrate()
  const app = useTincanban(), workspaceId = app.activeWorkspace.id
  await app.executeCommandAsync({ kind: "renameWorkspace", title: "Keeper board" })
  const ownerRaw = await readLocal("tincanban.local_profile.v1")
  if (!ownerRaw) throw new Error("Owner profile unavailable")
  resetIdentityStorageForTest()
  const keeper = await bootstrapIdentity("Keeper")
  const grant = await createWorkspaceGrant(owner, workspaceId, keeper.identity.personId, "editor", 2)
  const peer = await createPeerAdvertisement(keeper, { workspaceId, endpoint: "keeper-endpoint", grant,
    ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate], userAgent: "Keeper test" })
  await writeLocal("tincanban.local_profile.v1", ownerRaw)
  clearInMemoryProfileForReloadTest()
  const authority = await peerStore.getWorkspaceAuthority(workspaceId)
  if (!authority) throw new Error("Workspace authority unavailable")
  await peerStore.putWorkspaceCredentialProjection({ ...authority, transportSecret: "test-transport-secret" })
  const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => undefined, connect: async () => { throw new Error("Offline") } })
  if (!runtime) throw new Error("Workspace runtime unavailable")
  const saved = await readWorkspaceRevisionRecord(workspaceId)
  const document = await defaultStorage.loadWorkspaceDoc(workspaceId)
  if (!saved?.workspaceEngine || !document) throw new Error("Admitted workspace unavailable")
  const prior = evaluateWorkspaceCheckpoint(saved.workspaceEngine.configuration, null, saved.workspaceEngine.bytes, { type: "inspectEditorEvidence" })
  const raw = Automerge.change(Automerge.clone(document.doc), draft => { draft.title = "Unsigned raw history" })
  const rawHeads = Automerge.getHeads(raw)
  const { authority: evidence } = await localWorkspaceAdmissionAuthority({ id: workspaceId, ownerPersonId: owner.identity.personId })
  const { currentOwner, currentEpoch, ...controls } = evidence
  expect(currentEpoch).toBeGreaterThan(0)
  const recovered = evaluateWorkspaceCheckpoint(saved.workspaceEngine.configuration,
    { snapshot: { ...controls, workspaceId, expectedCurrentOwner: currentOwner, document: Array.from(Automerge.save(raw)) },
      proofs: prior.editorProofs }, undefined, { type: "recoverEditor", includeEditorDocument: true })
  expect(recovered.reviewPending).toBe(true)
  const result = await persistRuntimeCheckpoint(await openWorkspaceJournal(), workspaceId, saved.revision,
    { kind: "advance", bytes: recovered.checkpoint, projection: workspaceCheckpointProjection(recovered), reviewPending: true, checkWrite() {} }, () => {})
  expect(result.matched).toBe(true)
  Automerge.free(raw); Automerge.free(document.doc)
  await runtime.recordInvitation("keeper-invite", "keeper-endpoint", { workspaceId, peer, capabilities: workspacePeerCapabilities })
  const admission = await readWorkspaceAdmission(workspaceId)
  expect(admission?.heads).not.toEqual(rawHeads)
  const input = { workspaceId, personId: keeper.identity.personId, profile: owner, runtime, expectedGrantEpoch: 2, assertActive() {} }
  await revokeWorkspaceParticipant(input)
  const revision = await defaultStorage.readWorkspaceRevision(workspaceId)
  const first = await runtime.currentAuthority()
  expect(first.revocations).toHaveLength(1)
  expect((first.revocations[0] as { payload: { workspaceHeads: string[] } }).payload.workspaceHeads).toEqual(admission?.heads)
  await revokeWorkspaceParticipant(input)
  expect(await defaultStorage.readWorkspaceRevision(workspaceId)).toBe(revision)
  expect((await runtime.currentAuthority()).revocations).toEqual(first.revocations)
  const reopened = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile: owner, genesisOwner: owner.identity.personId,
    assertActive() {}, notify() {}, handshake: () => undefined, connect: async () => { throw new Error("Offline") } })
  if (!reopened) throw new Error("Workspace runtime unavailable after reopen")
  expect((await reopened.invitationMembers()).some(member => member.person === keeper.identity.personId)).toBe(false)
}, 30_000)
