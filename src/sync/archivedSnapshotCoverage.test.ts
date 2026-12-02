import { expect, test } from "vitest"
import { buildArchiveIndex, type ArchiveObjectStore } from "@meta-uber/mesh-replication/history-archive"
import { sha256Base64Url } from "../domain/identity"
import { archiveContainsAdmittedChange, archiveContainsHead } from "./archivedSnapshotCoverage"

test("Given a signed archive lists a quarantined change, when checking whether it covers an incoming head, then require an admitted original", async () => {
  const context = { workspaceId: "workspace", historyEpoch: 1, indexId: "catalogue" }
  const objects = new Map<string, Uint8Array>()
  const store: ArchiveObjectStore = {
    async read(id) { return objects.get(id) },
    async write(id, bytes) { objects.set(id, bytes) },
  }
  const hashes = ["a".repeat(64), "b".repeat(64)]
  const entries = []
  for (const [index, hash] of hashes.entries()) {
    const bytes = new TextEncoder().encode(JSON.stringify({
      kind: "workspace-history-archive-record", version: 1, workspaceId: context.workspaceId,
      historyEpoch: context.historyEpoch, hash,
      observation: index === 0 ? { type: "quarantined", reason: "missing authorization" } : { type: "admitted", role: "owner" },
    }))
    const objectId = await sha256Base64Url(bytes)
    await store.write(objectId, bytes)
    entries.push({ key: `change/${hash}`, objectId })
  }
  const root = await buildArchiveIndex(context, entries, store)
  await expect(archiveContainsHead({ context, root }, hashes[0]!, store.read)).resolves.toBe(true)
  await expect(archiveContainsAdmittedChange({ context, root }, hashes[0]!, store.read)).resolves.toBe(false)
  await expect(archiveContainsAdmittedChange({ context, root }, hashes[1]!, store.read)).resolves.toBe(true)
})
