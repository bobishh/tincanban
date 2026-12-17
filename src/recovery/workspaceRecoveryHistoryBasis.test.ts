import { expect, it } from "vitest"
import type { StoredReceivedHistoryBaseline, StoredWorkspaceSnapshot } from "../storageJournal"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"
import { recoverySnapshotHistoryBasis, recoveryHistoryAncestors } from "./workspaceRecoveryHistoryBasis"

const firstId = "A".repeat(43), secondId = "B".repeat(43), siblingId = "C".repeat(43)
function source(baselineId: string, state: StoredReceivedHistoryBaseline["state"] = "active") {
  const id = `board:baseline:${baselineId}`
  const value: StoredReceivedHistoryBaseline = { id, workspaceId: "board", state, baselineId, stageId: baselineId,
    signedJson: new TextEncoder().encode(JSON.stringify({ payload: { baselineId } })), document: new Uint8Array([1]),
    encryptedObjects: [], createdAt: "2026-12-01T00:00:00.000Z",
    peerProofs: { version: 1, objects: [{ objectId: firstId, bytes: new Uint8Array([2]) }] } }
  return { id, value }
}
function journal(rows: ReturnType<typeof source>[]) { return { receivedBaselines: rows } as WorkspaceRecoveryJournal }
function snapshot(baselineId?: string) {
  return { workspaceId: "board", ...(baselineId ? { receivedHistory: { baselineId, excludedLocalChangeHashes: [] } } : {}) } as StoredWorkspaceSnapshot
}

it("Given two retained accepted generations, When recovering the newer snapshot, Then select its exact basis without dropping the parent", () => {
  const parent = source(firstId), active = source(secondId), rows = [parent, active]
  expect(recoverySnapshotHistoryBasis(journal(rows), snapshot(secondId))).toBe(active.value)
  expect(rows).toEqual([parent, active])
})
it("Given an abandoned signed sibling, When recovering the accepted snapshot, Then never select the sibling by state or position", () => {
  const active = source(secondId)
  expect(recoverySnapshotHistoryBasis(journal([source(siblingId, "restored"), source(firstId), active]), snapshot(secondId))).toBe(active.value)
})
it("Given a snapshot pointer naming only a different retained row, Then refuse its forged active marker", () => {
  expect(() => recoverySnapshotHistoryBasis(journal([source(firstId)]), snapshot(secondId))).toThrow(/matching|active.*basis/i)
})
it("Given duplicate candidates for the exact active ID, Then refuse ambiguous original evidence", () => {
  expect(() => recoverySnapshotHistoryBasis(journal([source(secondId), source(secondId)]), snapshot(secondId))).toThrow(/ambiguous|duplicate/i)
})
it("Given a locally stored checkpoint without its proofs, Then recovery refuses the active basis", () => {
  const active = source(secondId)
  delete active.value.peerProofs
  expect(() => recoverySnapshotHistoryBasis(journal([active]), snapshot(secondId))).toThrow(/metadata is malformed/i)
})
it("Given a raw snapshot with retained historical rows, Then never promote an archival row to its basis", () => {
  expect(recoverySnapshotHistoryBasis(journal([source(firstId)]), snapshot())).toBeUndefined()
})

it("Given two archive generations and a sibling, When collecting recovery evidence, Then pass only the named ancestor to the engine", () => {
  const parent = source(firstId), sibling = source(siblingId, "restored"), active = source(secondId)
  active.value.signedJson = new TextEncoder().encode(JSON.stringify({ payload: { baselineId: secondId, previousBaselineId: firstId } }))
  expect(recoveryHistoryAncestors(journal([sibling, parent, active]), active.value)).toEqual([parent.value])
})
it("Given a retained predecessor pointing back to the active archive, Then reject the cycle", () => {
  const parent = source(firstId), active = source(secondId)
  active.value.signedJson = new TextEncoder().encode(JSON.stringify({ payload: { baselineId: secondId, previousBaselineId: firstId } }))
  parent.value.signedJson = new TextEncoder().encode(JSON.stringify({ payload: { baselineId: firstId, previousBaselineId: secondId } }))
  expect(() => recoveryHistoryAncestors(journal([parent, active]), active.value)).toThrow(/lineage is malformed/)
})

it("Given an active archive and its retained parent, when preparing engine evidence, then preserve exact signed bytes and proof objects in lineage order", async () => {
  const { recoveryEngineArchiveBaselines } = await import("./workspaceRecoveryEngine")
  const parent = source(firstId), active = source(secondId)
  active.value.signedJson = new TextEncoder().encode(JSON.stringify({ payload: { baselineId: secondId, previousBaselineId: firstId } }))
  const baselines = await recoveryEngineArchiveBaselines(journal([parent, active]), snapshot(secondId), [], () => {})
  expect(baselines).toHaveLength(2)
  expect(baselines[0]!.signed).toBe(btoa(String.fromCharCode(...parent.value.signedJson)).replace(/=/g, ""))
  expect(baselines[1]!.objects[firstId]).toBe("Ag")
})

it("Given an encrypted archive with no matching original source, when preparing recovery, then reject before using its objects", async () => {
  const { recoveryEngineArchiveBaselines } = await import("./workspaceRecoveryEngine")
  const active = source(secondId)
  delete active.value.peerProofs
  Object.assign(active.value, { scopeId: "scope", keyEpoch: 1, pinnedStorage: {}, wire: {} })
  await expect(recoveryEngineArchiveBaselines(journal([active]), snapshot(secondId), [], () => {})).rejects.toThrow(/source/i)
})

it("Given retained encrypted archive objects, when recovery reads them, then keep original proofs and refuse a missing object", async () => {
  const { buildArchiveIndex } = await import("@meta-uber/mesh-replication/history-archive")
  const { archiveLocatorKey, buildArchiveLocators } = await import("@meta-uber/mesh-replication/history-archive-locators")
  const { sealArchiveObject } = await import("@meta-uber/mesh-replication/history-archive-crypto")
  const { sha256Base64Url, toBase64Url } = await import("../domain/identity")
  const { recoveryEngineArchiveBaselines } = await import("./workspaceRecoveryEngine")
  const context = { workspaceId: "board", historyEpoch: 1, indexId: "catalogue" }, scope = { scopeId: "scope", keyEpoch: 1, key: new Uint8Array(32).fill(7) }
  const plain = new Map<string, Uint8Array>(), entries = []
  for (const name of ["control", "document"]) {
    const bytes = new TextEncoder().encode(name), objectId = await sha256Base64Url(bytes)
    plain.set(objectId, bytes); entries.push({ key: name, objectId })
  }
  const root = await buildArchiveIndex(context, entries, { read: async id => plain.get(id), write: async (id, bytes) => { plain.set(id, bytes) } })
  const objects = new Map<string, unknown>(), locators = []
  for (const [objectId, bytes] of plain) {
    const binding = { ...context, objectId, objectKind: (objectId === root.objectId ? "page" : "record") as "page" | "record", partIndex: 0, partCount: 1 }
    const sealed = await sealArchiveObject(scope, binding, bytes)
    objects.set(sealed.ciphertextId, sealed.object); locators.push({ key: await archiveLocatorKey(binding), ciphertextId: sealed.ciphertextId })
  }
  locators.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const locator = await buildArchiveLocators(scope, { ...context, indexId: "archive-locators" }, locators, { ensureCurrent: () => {}, write: async (binding, bytes) => {
    const sealed = await sealArchiveObject(scope, binding, bytes); objects.set(sealed.ciphertextId, sealed.object); return sealed
  } })
  const active = source(secondId)
  active.value.signedJson = new TextEncoder().encode(JSON.stringify({ payload: { workspaceId: "board", historyEpoch: 1, baselineId: secondId, sourceHeads: [], archive: { context, root } } }))
  delete active.value.peerProofs
  Object.assign(active.value, { scopeId: "scope", keyEpoch: 1, pinnedStorage: {}, wire: {} })
  const records = [{ kind: "archive-source" as const, id: "original", workspaceId: "board", scopeId: "scope", keyEpoch: 1,
    key: toBase64Url(scope.key), roots: [locator], signedJson: toBase64Url(active.value.signedJson), authorityEvidence: {} },
    ...[...objects].map(([ciphertextId, object]) => ({ kind: "encrypted-object" as const, scopeId: "scope", ciphertextId, object: object as never }))]
  const result = await recoveryEngineArchiveBaselines(journal([active]), snapshot(secondId), records, () => {})
  expect(Object.keys(result[0]!.objects)).toHaveLength(3)
  await expect(recoveryEngineArchiveBaselines(journal([active]), snapshot(secondId), records.slice(0, -1), () => {})).rejects.toThrow()
})
