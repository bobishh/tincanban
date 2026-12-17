import { expect, test } from "./support/coverage"
import { createJobSearchWorkspace } from "./support/workspaces"

test("Given a private workspace recovery file, when created then inspected and restored, then words appear only after creation and replacement stays explicit", async ({ page }) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message, options?: Transferable[] | StructuredSerializeOptions) {
      if (message?.request?.kind === "history-recovery-export") {
        const transferred = Array.isArray(options) ? options : options?.transfer ?? []
        sessionStorage.setItem("recovery-export-port", String(transferred.some(value => value instanceof MessagePort)))
      }
      if (message?.request?.kind === "workspace-engine" && message.request.action &&
          JSON.parse(message.request.action).type === "inspectEditorEvidence" && sessionStorage.getItem("fail-recovery-export-worker")) {
        sessionStorage.removeItem("fail-recovery-export-worker")
        this.dispatchEvent(new ErrorEvent("error", { message: "Recovery export worker stopped" }))
        return
      }
      if (message?.request?.kind === "workspace-recovery-admission" && sessionStorage.getItem("fail-recovery-worker")) {
        sessionStorage.removeItem("fail-recovery-worker")
        this.dispatchEvent(new ErrorEvent("error", { message: "Recovery history worker stopped" }))
        return
      }
      if (Array.isArray(options)) send.call(this, message, { transfer: options })
      else send.call(this, message, options)
    }
  })
  await page.goto("/")
  await createJobSearchWorkspace(page, "Private recovery board")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const sync = page.getByRole("dialog", { name: "Settings", exact: true })
  await sync.getByRole("tab", { name: "Identity", exact: true }).click()
  const backups = sync.getByRole("region", { name: "Private workspace recovery" })
  await expect(backups.getByRole("button", { name: "Create private recovery backup", exact: true })).toBeVisible()
  await expect(backups.getByLabel("Recovery words", { exact: true })).toHaveCount(0)
  await page.evaluate(() => sessionStorage.setItem("fail-recovery-export-worker", "true"))
  await backups.getByRole("button", { name: "Create private recovery backup", exact: true }).click()
  await expect(backups.getByRole("alert")).toContainText("Recovery export worker stopped")
  await expect(backups.getByLabel("Recovery words", { exact: true })).toHaveCount(0)
  const downloadEvent = page.waitForEvent("download")
  await backups.getByRole("button", { name: "Retry private backup", exact: true }).click()
  const file = await (await downloadEvent).path()
  expect(await page.evaluate(() => sessionStorage.getItem("recovery-export-port"))).toBe("true")
  const words = await backups.getByLabel("Recovery words", { exact: true }).inputValue()
  expect(words.trim().length).toBeGreaterThan(0)
  await backups.locator('input[type="file"]').setInputFiles(file!)
  await backups.getByLabel("Recovery words to inspect").fill("incorrect words")
  await backups.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
  await expect(backups.getByRole("alert")).toBeVisible()
  await expect(backups.getByRole("button", { name: "Restore recovered workspace", exact: true })).toHaveCount(0)
  await backups.getByLabel("Recovery words to inspect").fill(words)
  await page.evaluate(() => sessionStorage.setItem("fail-recovery-worker", "true"))
  await backups.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
  const preview = backups.getByRole("region", { name: "Recovery preview" })
  await expect(backups.getByRole("alert")).toContainText("Recovery history worker stopped")
  await expect(preview).toHaveCount(0)
  await backups.getByRole("button", { name: "Retry inspection", exact: true }).click()
  await expect(preview.getByText(/Workspace:\s*Private recovery board/)).toBeVisible()
  await expect(backups.getByText(/complete backup/i)).toBeVisible()
  const replace = backups.getByLabel("Replace an existing local copy of this workspace")
  await expect(replace).toBeVisible()
  await expect(backups.getByRole("button", { name: "Restore recovered workspace", exact: true })).toBeDisabled()
  await replace.check()
  await backups.getByRole("button", { name: "Restore recovered workspace", exact: true }).click()
  await expect(backups.getByRole("status")).toContainText(/restored/i)
  await expect(preview.getByText(/Workspace:\s*Private recovery board/)).toBeVisible()
  await page.reload()
  await expect(page.getByLabel("Workspace role: owner", { exact: true })).toBeVisible()
  const restored = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { openWorkspaceJournal, requestResult, transactionDone } = await import("/src/storageJournal.ts")
    const { readWorkspaceEngineDocument } = await import("/src/runtime/workspaceEnginePolicy.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.whenReady()
    const id = app.activeWorkspace.id
    const db = await openWorkspaceJournal()
    const tx = db.transaction(["revisions", "snapshots"], "readonly")
    const done = transactionDone(tx)
    const [revision, snapshot] = await Promise.all([
      requestResult(tx.objectStore("revisions").get(id)), requestResult(tx.objectStore("snapshots").get(id)),
    ])
    await done
    if (!revision?.recoveryId || !revision.workspaceEngine) throw new Error("Restored revision has no workspace engine checkpoint")
    const doc = A.load(readWorkspaceEngineDocument(revision.workspaceEngine))
    try { return { title: doc.title, matchesSnapshot: A.getHeads(doc).sort().join() === [...snapshot.heads].sort().join(),
      duplicateReviewEvidence: "causalEvidence" in snapshot } }
    finally { A.free(doc) }
  })
  expect(restored).toEqual({ title: "Private recovery board", matchesSnapshot: true, duplicateReviewEvidence: false })
})

test("Given a real private backup from another identity, when inspected on this device, then show its file scope and keep restore disabled without adopting identity", async ({ page, browser }) => {
  await page.goto("/")
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const backup = page.getByRole("region", { name: "Private workspace recovery" })
  const downloadEvent = page.waitForEvent("download")
  await backup.getByRole("button", { name: "Create private recovery backup", exact: true }).click()
  const path = await (await downloadEvent).path()
  const words = await backup.getByLabel("Recovery words", { exact: true }).inputValue()
  const context = await browser.newContext()
  try {
    const recipient = await context.newPage()
    await recipient.goto("/")
    await expect(recipient.getByLabel("Workspace role: owner")).toBeVisible()
    const before = await recipient.evaluate(async () => {
      const identity = await (await import("/src/domain/identity.ts")).bootstrapIdentity()
      return identity.identity.personId
    })
    await recipient.getByRole("button", { name: "Settings", exact: true }).click()
    const inspection = recipient.getByRole("region", { name: "Private workspace recovery" })
    await inspection.locator('input[type="file"]').setInputFiles(path!)
    await inspection.getByLabel("Recovery words to inspect").fill(words)
    await inspection.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
    await expect(inspection.getByRole("region", { name: "Recovery preview" })).toContainText("Different identity")
    await expect(inspection.getByRole("region", { name: "Recovery preview" })).toContainText("Inspection only")
    await expect(inspection.getByRole("button", { name: "Restore recovered workspace", exact: true })).toBeDisabled()
    await expect(inspection.getByRole("alert")).toContainText("Workspace restore requires the same identity")
    expect(await recipient.evaluate(async () => (await (await import("/src/domain/identity.ts")).bootstrapIdentity()).identity.personId)).toBe(before)
  } finally { await context.close() }
})
