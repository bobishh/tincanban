import { readFile } from "node:fs/promises"
import { beforeAll, expect, test, vi } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { decodeBlindBytes, encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { prepareWorkspaceReplicaDelta, readWorkspaceReplicaSnapshot, type WorkspaceReplicaSnapshot } from "./workspaceReplicaPayload"

vi.mock("@automerge/automerge/slim", { spy: true })

beforeAll(async () => { await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")) })
const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

async function encodeDelta(before: WorkspaceReplicaSnapshot, after: WorkspaceReplicaSnapshot) {
  const { base } = await prepareWorkspaceReplicaDelta(before)
  return (await prepareWorkspaceReplicaDelta(after, base)).delta
}

function fixture() {
  const before = Automerge.from({ title: "Initial", notes: "" })
  const document = encodeBlindBytes(Automerge.save(before))
  const after = Automerge.change(before, draft => { draft.title = "Updated" })
  const snapshot: WorkspaceReplicaSnapshot = { version: 1, workspaceId: "board", document,
    authorization: { version: 1, records: ["initial proof"], authority: { epoch: 1 } }, chat: null }
  const updated: WorkspaceReplicaSnapshot = { ...snapshot, document: encodeBlindBytes(Automerge.save(after)),
    authorization: { version: 1, records: ["initial proof", "edit proof"], authority: { epoch: 1 } } }
  return { before, after, snapshot, updated, close: () => Automerge.free(after) }
}

test("Given a delta completing the local frontier, when received, then restore the sender state without copying its full history", async () => {
  const f = fixture()
  const clone = vi.spyOn(Automerge, "clone")
  const { base } = await prepareWorkspaceReplicaDelta(f.snapshot)
  const load = vi.spyOn(Automerge, "load").mockClear()
  try {
    const { delta } = await prepareWorkspaceReplicaDelta(f.updated, base)
    expect(load).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledWith(decodeBlindBytes(f.updated.document))
    const snapshot = await readWorkspaceReplicaSnapshot(delta!, "board", async () => decodeBlindBytes(f.snapshot.document))
    const restored = Automerge.load<{ title: string }>(decodeBlindBytes(snapshot.document))
    try {
      expect(restored.title).toBe("Updated")
      expect(Automerge.getHeads(restored)).toEqual(Automerge.getHeads(f.after))
      expect(clone).not.toHaveBeenCalled()
    } finally { Automerge.free(restored) }
  } finally { load.mockRestore(); clone.mockRestore(); f.close() }
})

test("Given an older delta whose entire frontier was archived, when replayed after compaction, then keep the compact document and deliver its other state", async () => {
  const f = fixture()
  const compact = Automerge.from({ title: "Compacted" })
  const checkArchive = vi.fn(async () => true)
  try {
    const delta = (await encodeDelta(f.snapshot, f.updated))!
    const restored = await readWorkspaceReplicaSnapshot(delta, "board", async () => Automerge.save(compact), checkArchive)
    expect(restored).toEqual({ archived: true, workspaceId: "board", chat: null })
    expect(checkArchive).toHaveBeenCalledWith(Automerge.getHeads(f.after))
  } finally { Automerge.free(compact); f.close() }
})

test("Given both snapshots already share an owner checkpoint, when a card changes, then send only the new document changes", async () => {
  const f = fixture()
  const history = { signedJson: "e30", document: "AQ", proofs: [{ objectId: "A".repeat(43), bytes: "AQ" }] }
  try {
    const delta = await encodeDelta({ ...f.snapshot, version: 2, history }, { ...f.updated, version: 2, history })
    expect(delta).toBeDefined()
    const snapshot = await readWorkspaceReplicaSnapshot(delta!, "board", async () => decodeBlindBytes(f.snapshot.document))
    expect(snapshot.document).toBe(f.updated.document)
    expect(snapshot.history).toBeUndefined()
  } finally { f.close() }
})

test("Given a document delta and a concurrent local edit, when replayed twice, then preserve both edits without duplicating changes", async () => {
  const f = fixture()
  let local = Automerge.load<{ title: string; notes: string }>(decodeBlindBytes(f.snapshot.document))
  try {
    local = Automerge.change(local, draft => { draft.notes = "Concurrent local note" })
    let bytes = Automerge.save(local)
    const delta = (await encodeDelta(f.snapshot, f.updated))!
    for (let pass = 0; pass < 2; pass++) {
      const snapshot = await readWorkspaceReplicaSnapshot(delta, "board", async () => bytes)
      const current = Automerge.load(bytes), incoming = Automerge.load<{ notes: string }>(decodeBlindBytes(snapshot.document))
      try {
        expect(incoming.notes).toBe("")
        bytes = Automerge.save(Automerge.merge(current, incoming))
      } finally { Automerge.free(current); Automerge.free(incoming) }
      expect(snapshot.authorization).toEqual(f.updated.authorization)
    }
    const merged = Automerge.load<{ title: string; notes: string }>(bytes)
    try {
      expect(merged.title).toBe("Updated")
      expect(merged.notes).toBe("Concurrent local note")
      expect(Automerge.getAllChanges(merged)).toHaveLength(3)
    } finally { Automerge.free(merged) }
  } finally { Automerge.free(local); f.close() }
})

test.each(["policy", "chat", "attachments", "history", "unrelated document"] as const)(
  "Given a %s change, when preparing replica delivery, then retain a full snapshot", async field => {
    const f = fixture()
    let unrelated: ReturnType<typeof Automerge.from> | undefined
    try {
      const next = { ...f.updated }
      if (field === "policy") next.authorization = { version: 1, records: [], authority: { epoch: 2 } }
      if (field === "chat") next.chat = { messages: ["new message"] }
      if (field === "attachments") next.attachments = []
      if (field === "history") next.history = { signed: "baseline" }
      if (field === "unrelated document") { unrelated = Automerge.from({ title: "Unrelated" }); next.document = encodeBlindBytes(Automerge.save(unrelated)) }
      expect(await encodeDelta(f.snapshot, next)).toBeUndefined()
    } finally { if (unrelated) Automerge.free(unrelated); f.close() }
  })

test.each([null, [], { version: 1, kind: "document-changes", changes: ["change"] },
  { version: 3, kind: "document-changes", changes: [] }, { version: 3, kind: "document-changes", changes: [1] },
  { version: 3, kind: "document-changes", changes: ["change"], history: {} },
  { version: 3, kind: "document-changes", changes: ["change"], document: "ambiguous" },
  { version: 1, kind: "future", document: "unknown format" }, { version: 2, document: "missing history" }])(
  "Given a malformed replica payload %j, when decoded, then reject before reading local history", async value => {
    const read = vi.fn<() => Promise<Uint8Array>>()
    const payload = value && !Array.isArray(value) ? { workspaceId: "board", authorization: { signed: true }, chat: null, ...value } : value
    await expect(readWorkspaceReplicaSnapshot(encoded(payload), "board", read)).rejects.toThrow(/snapshot/)
    expect(read).not.toHaveBeenCalled()
  })

test("Given an existing full snapshot, when decoded, then preserve it without requiring a local document", async () => {
  const f = fixture(), read = vi.fn<() => Promise<Uint8Array>>()
  try {
    expect(await readWorkspaceReplicaSnapshot(encoded(f.snapshot), "board", read)).toEqual(f.snapshot)
    expect(read).not.toHaveBeenCalled()
  } finally { f.close() }
})

test("Given a snapshot carries a history reference, when decoding, then require the referenced snapshot version and its archive", async () => {
  const f = fixture(), read = vi.fn<() => Promise<Uint8Array>>()
  try {
    const snapshot = { ...f.snapshot, version: 4, history: { kind: "archive-reference", signedJson: "e30" }, historyArchive: {} }
    await expect(readWorkspaceReplicaSnapshot(encoded(snapshot), "board", read)).resolves.toEqual(snapshot)
    await expect(readWorkspaceReplicaSnapshot(encoded({ ...snapshot, version: 2 }), "board", read)).rejects.toThrow(/snapshot/)
    await expect(readWorkspaceReplicaSnapshot(encoded({ ...snapshot, historyArchive: undefined }), "board", read)).rejects.toThrow(/snapshot/)
    expect(read).not.toHaveBeenCalled()
  } finally { f.close() }
})

test.each(["unavailable head", "head before supplied changes"] as const)(
  "Given a delta with an %s, when decoded, then reject instead of acknowledging an incomplete sender state", async scenario => {
    const f = fixture()
    const base = Automerge.load(decodeBlindBytes(f.snapshot.document))
    try {
      const payload = JSON.parse(new TextDecoder().decode((await encodeDelta(f.snapshot, f.updated))!)) as { heads: string[] }
      payload.heads = scenario === "unavailable head" ? ["f".repeat(64)] : Automerge.getHeads(base)
      await expect(readWorkspaceReplicaSnapshot(encoded(payload), "board", async () => decodeBlindBytes(f.snapshot.document)))
        .rejects.toThrow(/dependencies|snapshot/)
    } finally { Automerge.free(base); f.close() }
  })
