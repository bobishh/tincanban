import { unzipSync } from "fflate"
import { expect, test } from "./support/coverage"

test("Given local boards, when exporting all from settings, then download a ZIP of individual board bundles", async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } })?.request?.kind === "workspace-bundle-export") {
        sessionStorage.setItem("workspace-bundle-export-worker", "used")
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled({ timeout: 30000 })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("tab", { name: "Workspace", exact: true }).click()
  const files = settings.getByRole("region", { name: "Workspace files", exact: true })
  const downloadPromise = page.waitForEvent("download")
  await files.getByRole("button", { name: "Export all boards", exact: true }).click()
  const download = await downloadPromise
  expect(await page.evaluate(() => sessionStorage.getItem("workspace-bundle-export-worker"))).toBe("used")
  expect(download.suggestedFilename()).toMatch(/^tincanban-boards-\d{4}-\d{2}-\d{2}\.zip$/u)

  const stream = await download.createReadStream()
  if (!stream) throw new Error("The all-board ZIP download could not be read")
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  const archive = unzipSync(new Uint8Array(Buffer.concat(chunks)))
  const bundles = Object.entries(archive).filter(([filename]) => filename.endsWith(".tincanban"))
  expect(bundles.length).toBeGreaterThan(0)
  expect(Object.keys(archive)).toEqual(bundles.map(([filename]) => filename))
  expect(bundles.every(([filename]) => !filename.includes("/") && !filename.includes("\\"))).toBe(true)
  for (const [, bundle] of bundles) {
    const entries = Object.keys(unzipSync(bundle))
    expect(entries).toContain("manifest.json")
    expect(entries).toContain("workspace.automerge")
    expect(entries).toContain("workspace.json")
  }
})

test("A pre-engine board stays outside startup and remains available through explicit export", async ({ page }) => {
  await page.goto("/")
  const workspaces = page.getByRole("button", { name: "Open workspaces", exact: true })
  await expect(workspaces).toBeEnabled({ timeout: 30_000 })
  const previous = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { createWorkspaceDoc } = await import("/src/test/boardFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { openWorkspaceJournal, transactionDone } = await import("/src/storageJournal.ts")
    const { writeLocal } = await import("/src/localDb.ts")
    const { registerWorkspaceInCurrentRoot } = await import("/src/statePersonalRoot.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const profile = useTincanban().getCurrentProfile()!
    const id = crypto.randomUUID()
    const source = createWorkspaceDoc(id, "Earlier local board", profile.identity.personId, "blank")
    const old = { ...source, formatVersion: 2, deleted: false }
    for (const entity of Object.values(old.entities)) {
      Object.assign(entity, { deleted: false })
      Reflect.deleteProperty(entity, "archivedAt")
    }
    const doc = A.from(old)
    try {
      const transaction = (await openWorkspaceJournal()).transaction(["snapshots", "revisions"], "readwrite")
      const done = transactionDone(transaction)
      transaction.objectStore("snapshots").put({ id, workspaceId: id, title: doc.title, ownerPersonId: doc.ownerPersonId,
        heads: A.getHeads(doc), bytes: A.save(doc), savedAt: new Date().toISOString(), archivedAt: null })
      transaction.objectStore("revisions").put({ id, workspaceId: id, revision: crypto.randomUUID() })
      await done
      await registerWorkspaceInCurrentRoot(defaultStorage, profile, id, "genesis")
      await writeLocal("tincanban.active_workspace_id", id)
      return { id, revision: await defaultStorage.readWorkspaceRevision(id), heads: A.getHeads(doc), original: Array.from(A.save(doc)) }
    } finally { A.free(doc) }
  })
  await page.reload()
  await expect(workspaces).toBeEnabled({ timeout: 30_000 })
  const opened = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    return { selected: app.activeWorkspace.id, available: app.availableWorkspaces.value.map(board => board.id) }
  })
  expect(opened.selected).not.toBe(previous.id)
  expect(opened.available).not.toContain(previous.id)

  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("tab", { name: "Workspace", exact: true }).click()
  const downloadPromise = page.waitForEvent("download")
  await settings.getByRole("button", { name: "Export all boards", exact: true }).click()
  const stream = await (await downloadPromise).createReadStream()
  if (!stream) throw new Error("The board export could not be read")
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  const archive = unzipSync(new Uint8Array(Buffer.concat(chunks)))
  const exported = Object.values(archive).map(bundle => unzipSync(bundle)).find(files => {
    return JSON.parse(Buffer.from(files["manifest.json"]!).toString()).workspaceId === previous.id
  })
  expect(JSON.parse(Buffer.from(exported!["workspace.json"]!).toString())).toMatchObject({
    id: previous.id, title: "Earlier local board", formatVersion: 2,
  })
  expect(Array.from(exported!["workspace.automerge"]!)).toEqual(previous.original)
  const retained = await page.evaluate(async id => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { openWorkspaceJournal, readWorkspaceEngineCheckpoint, requestResult, transactionDone } = await import("/src/storageJournal.ts")
    const tx = (await openWorkspaceJournal()).transaction("snapshots")
    const done = transactionDone(tx)
    const snapshot = await requestResult(tx.objectStore("snapshots").get(id))
    await done
    return { revision: await defaultStorage.readWorkspaceRevision(id), heads: snapshot?.heads,
      checkpoint: Boolean(await readWorkspaceEngineCheckpoint(id)) }
  }, previous.id)
  expect(retained).toEqual({ revision: previous.revision, heads: previous.heads, checkpoint: false })
})
