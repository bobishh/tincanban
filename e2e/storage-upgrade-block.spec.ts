import { expect, test } from "./support/coverage"

for (const version of [2, 3]) {
test(`Given a held version ${version} journal with existing deltas, When the storage upgrade is blocked, Then startup explains recovery and preserves the original records and indexes alongside revision storage after the old tab closes`, async ({ page, context, baseURL }) => {
  await page.route("**/version-two.html", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Version two holder</title>" }))
  await page.goto((baseURL ?? "http://127.0.0.1:4244") + "/version-two.html")
  await page.evaluate(version => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("tincanban-workspace-state", version)
    request.onupgradeneeded = () => {
      for (const name of ["changes", "proofs", "receipts", "snapshots", "authorizations", "frontiers", "deltas"]) {
        const store = request.result.createObjectStore(name, { keyPath: "id" })
        store.createIndex("workspaceId", "workspaceId", { unique: false })
        if (name === "snapshots") store.createIndex("catalog", ["workspaceId", "title", "savedAt"])
        if (name === "deltas" && version === 3) store.createIndex("sequence", ["workspaceId", "generation", "sequence"], { unique: true })
      }
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const write = database.transaction("deltas", "readwrite")
      for (const sequence of [10, 2]) write.objectStore("deltas").put({ id: `retained-${sequence}`,
        workspaceId: "upgrade-proof", generation: "retained", sequence, command: { retained: true } })
      write.oncomplete = () => resolve()
      write.onabort = () => reject(write.error)
      ;(window as Window & { versionTwoJournal?: IDBDatabase }).versionTwoJournal = database
    }
  }), version)
  const app = await context.newPage()
  await app.goto(baseURL ?? "http://127.0.0.1:4244")
  await expect(app.getByRole("alert")).toContainText("Close other tincanban tabs and reload", { timeout: 8_000 })
  await page.close()
  await app.reload()
  await expect(app.getByRole("button", { name: "Sync", exact: true })).toBeEnabled({ timeout: 15_000 })
  expect(await app.evaluate(() => new Promise<{ version: number; rows: unknown[]; ordered: boolean; revisions: boolean }>((resolve, reject) => {
    const request = indexedDB.open("tincanban-workspace-state")
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const read = database.transaction("deltas", "readonly")
      const deltas = read.objectStore("deltas")
      const ordered = deltas.indexNames.contains("sequence")
      const rows = ordered ? deltas.index("sequence").getAll() : deltas.getAll()
      rows.onsuccess = () => {
        resolve({ version: database.version, rows: rows.result, ordered, revisions: database.objectStoreNames.contains("revisions") })
        database.close()
      }
      rows.onerror = () => { reject(rows.error); database.close() }
    }
  }))).toEqual({
    version: 11, ordered: version === 3, revisions: true,
    rows: (version === 3 ? [2, 10] : [10, 2]).map(sequence => ({ id: `retained-${sequence}`,
      workspaceId: "upgrade-proof", generation: "retained", sequence, command: { retained: true } })),
  })
  await app.close()
})
}

test("Given normal browser storage, when tincanban starts, then workspace controls load", async ({ page, baseURL }) => {
  await page.goto(baseURL ?? "http://127.0.0.1:4244")
  await expect(page.getByRole("button", { name: "Sync", exact: true })).toBeEnabled({ timeout: 15_000 })
  await expect(page.getByRole("status", { name: "Board status" })).toHaveCount(0)

})
