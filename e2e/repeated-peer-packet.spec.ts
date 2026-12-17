import { expect, test } from "./support/coverage"
import { populatedBoard } from "./support/detailedBoard"

test("Given a detailed board and a committed peer packet, When duplicates repeat around a local stage change, Then history stays idle and a changed signature still fails", async ({ page }) => {
  test.setTimeout(120_000)
  await populatedBoard(page, true)
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { pendingOwnerEdit } = await import("/e2e/support/causalPeer.ts")
    const packet = await pendingOwnerEdit("Signed remote edit")
    await packet.deliver()
    await app.reconcile()
    const doc = app.getActiveDoc()!
    if (doc.title !== "Signed remote edit") throw new Error("Missing admitted peer edit")
    await app.executeCommandAsync({ kind: "setEntityArchived", entityId: "performance-card-0", archived: true })
    const before = await defaultStorage.readWorkspaceRevision(doc.id)
    const version = app.docVersion.value
    for (let index = 0; index < 4; index++) await packet.deliver()
    const after = await defaultStorage.readWorkspaceRevision(doc.id)
    const editorUpdates = app.docVersion.value - version
    let rejected = ""
    try { await packet.deliver("forged") }
    catch (error) { rejected = error instanceof Error ? error.message : String(error) }
    return { sameRevision: before === after, editorUpdates, rejected }
  })
  expect(result.sameRevision).toBe(true)
  expect(result.editorUpdates).toBe(0)
  expect(result.rejected).toMatch(/signature|authorization|batch ID mismatch/i)
  await page.reload()
  await page.getByRole("region", { name: "Archive", exact: true }).getByRole("button", { name: "Open Archive with 1 cards", exact: true }).click()
  await expect(page.getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible()
})
