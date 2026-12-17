import { expect, it } from "vitest"
import * as Automerge from "@automerge/automerge/slim"
import { readFile } from "node:fs/promises"
import { createWorkspaceDoc } from "../test/boardFixture"
import { inspectWorkspaceDocument } from "./workspaceDocumentInspection"

it("compares a supplied workspace frontier with the exact admitted document", async () => {
  await Automerge.initializeWasm(new Uint8Array(await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")))
  const base = Automerge.from(createWorkspaceDoc("frontier-board", "Board", "owner", "job-search"))
  const next = Automerge.change(Automerge.clone(base), draft => { draft.title = "Updated" })
  const other = Automerge.from(createWorkspaceDoc("other-board", "Other", "owner", "job-search"))
  try {
    const bytes = Automerge.save(next)
    expect(await inspectWorkspaceDocument({ kind: "frontier-in-document", bytes, candidateBytes: Automerge.save(base) })).toBe(true)
    expect(await inspectWorkspaceDocument({ kind: "frontier-in-document", bytes, candidateBytes: Automerge.save(other) })).toBe(false)
  } finally { Automerge.free(base); Automerge.free(next); Automerge.free(other) }
})
