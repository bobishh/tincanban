import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { readFile } from "node:fs/promises"
import { IDBFactory } from "fake-indexeddb"
import * as Automerge from "@automerge/automerge/slim"
import { createRecoverableIdentity } from "@meta-uber/mesh-identity"
import { createWorkspaceDeparture } from "./meshRecords"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { localDepartureFiles, receiveDepartureFiles } from "./workspaceDepartureFiles"
import { writeStoredAttachment } from "../attachments"
import { blake3HashFor } from "@meta-uber/mesh-blob"

beforeAll(async () => { await Automerge.initializeWasm(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")) })
afterEach(() => { vi.unstubAllGlobals() })

it("Given an admitted departure frontier referencing a local file, when confirming delivery, then wait for durable file persistence and reject unrelated blob requests", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory())
  const { profile } = await createRecoverableIdentity("better", "Participant")
  const data = new Uint8Array([1, 2, 3])
  const file = { blobId: `blake3:${blake3HashFor(data)}`, size: 3, mediaType: "text/plain", name: "pending.txt" }
  await writeStoredAttachment(file, data)
  const doc = Automerge.from({ id: "board", entities: { attachment: { id: "attachment", kind: "document", file } } } as unknown as WorkspaceDocumentV2)
  const departure = await createWorkspaceDeparture(profile, "board", 1, Automerge.getHeads(doc), [profile.certificate])
  const bytes = Automerge.save(doc)
  const read = async () => bytes
  const blobs = await localDepartureFiles(bytes, departure)
  expect(blobs).toEqual([file])
  const delivery = { departure, blobs }
  let release!: () => void
  const save = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
  let finished = false
  const pending = receiveDepartureFiles(delivery, "board", profile.identity.personId, read, save).then(() => { finished = true })
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
  expect(finished).toBe(false)
  release()
  await pending
  save.mockClear()
  const unrelated = { ...file, blobId: `blake3:${"b".repeat(64)}` }
  await expect(receiveDepartureFiles({ departure, blobs: [unrelated] }, "board", profile.identity.personId, read, save))
    .rejects.toThrow("not referenced")
  expect(save).not.toHaveBeenCalled()
  Automerge.free(doc)
})
