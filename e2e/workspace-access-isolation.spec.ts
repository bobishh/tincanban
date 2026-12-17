import { expect, test } from "./support/coverage"
import { faviconRole } from "./support/favicon"
import { createJobSearchWorkspace } from "./support/workspaces"

test("Given an unreadable authority on one board, when creating and importing another board, then its owner access survives", async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    const genesisJobs: string[] = []
    Object.assign(window, { genesisJobs })
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = (message as { request?: { kind?: string; source?: { kind?: string } } })?.request
      if (request?.kind === "workspace-genesis") genesisJobs.push(request.source?.kind ?? "")
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await page.goto("/")
  await createJobSearchWorkspace(page, "Broken authority")
  expect(await page.evaluate(() => (window as Window & { genesisJobs: string[] }).genesisJobs)).toEqual(["new", "new"])
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  const brokenWorkspaceId = await page.evaluate(async () => (await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id)
  await createJobSearchWorkspace(page, "Healthy sibling")
  await page.evaluate(async workspaceId => {
    const { STORE_AUTHORITY } = await import("/src/app/peer/peerStore.ts")
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("tincanban-peer-catalog-v1")
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction(STORE_AUTHORITY, "readwrite")
    transaction.objectStore(STORE_AUTHORITY).put({ workspaceId, ownerPublicKey: "invalid-key" })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
    database.close()
  }, brokenWorkspaceId)
  await page.reload()
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  await expect(page.getByRole("button", { name: /Add lead to/ }).first()).toBeVisible()
  await expect.poll(() => faviconRole(page)).toEqual({ role: "owner", body: "#d5b16d" })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const sync = page.getByRole("dialog", { name: "Settings", exact: true })
  await sync.getByRole("tab", { name: "Workspace", exact: true }).click()
  const downloadEvent = page.waitForEvent("download")
  await sync.getByRole("button", { name: "Export .tincanban", exact: true }).click()
  const bundle = await (await downloadEvent).path()
  await sync.getByRole("button", { name: "Dismiss", exact: true }).first().click()
  await page.getByRole("button", { name: "Open workspaces", exact: true }).click()
  const workspaces = page.getByRole("dialog", { name: "Workspaces", exact: true })
  const chooserEvent = page.waitForEvent("filechooser")
  await workspaces.getByRole("button", { name: "Import as new board", exact: true }).click()
  await (await chooserEvent).setFiles(bundle!)
  await expect(workspaces).toBeHidden()
  await expect(page.getByRole("status").filter({ hasText: "Imported as a new board" })).toBeVisible()
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { genesisJobs: string[] }).genesisJobs)).toEqual(["copy"])
  await page.reload()
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
})
