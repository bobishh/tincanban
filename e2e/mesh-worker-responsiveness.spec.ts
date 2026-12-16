import { expect, test } from "./support/coverage"
import { populatedBoard } from "./support/detailedBoard"

test("Given mesh computation pending in its worker, when searching cards, then board responds before computation completes", async ({ page }) => {
  await populatedBoard(page)
  await page.evaluate(async () => {
    const { evaluateWorkspaceInWorker } = await import("/src/sync/workspaceEngineWorkerClient.ts")
    const { readWorkspaceEngineCheckpoint } = await import("/src/sync/workspaceEngineCheckpoint.ts")
    const state = (await import("/src/test/stateFixture.ts")).useTincanban()
    const checkpoint = (await readWorkspaceEngineCheckpoint(state.activeWorkspace.id))!
    await evaluateWorkspaceInWorker(checkpoint.configuration, "null", checkpoint.bytes, '{"type":"inspect"}', Date.now())
  })
  const worker = page.workers().find(worker => worker.url().includes("workspaceEngineWorker"))
  if (!worker) throw new Error("The board did not start its workspace engine worker")
  let finished = false
  const busy = worker.evaluate(() => {
    const until = Date.now() + 2_000
    while (Date.now() < until) { /* deterministic pending CPU work outside UI */ }
  }).then(() => { finished = true })
  const computing = page.evaluate(async () => {
    const { evaluateWorkspaceInWorker } = await import("/src/sync/workspaceEngineWorkerClient.ts")
    const { readWorkspaceEngineCheckpoint } = await import("/src/sync/workspaceEngineCheckpoint.ts")
    const state = (await import("/src/test/stateFixture.ts")).useTincanban()
    const checkpoint = (await readWorkspaceEngineCheckpoint(state.activeWorkspace.id))!
    const reply = await evaluateWorkspaceInWorker(checkpoint.configuration, "null", checkpoint.bytes,
      '{"type":"inspectEditor"}', Date.now())
    return JSON.parse(reply).editorDocument.length > 0
  })
  await page.getByRole("searchbox", { name: "Search cards" }).fill("missing-while-syncing")
  await expect(page.getByText("No matching cards", { exact: true })).toBeVisible()
  expect(finished).toBe(false)
  await busy
  expect(await computing).toBe(true)
  await page.getByRole("button", { name: "Clear search and filters" }).click()
  await expect(page.locator(".board .lead-card")).toHaveCount(55)
})

test("Given malformed mesh data, when worker rejects it, then board remains usable and valid computation can retry", async ({ page }) => {
  await populatedBoard(page)
  const result = await page.evaluate(async () => {
    const { evaluateWorkspaceInWorker } = await import("/src/sync/workspaceEngineWorkerClient.ts")
    const { readWorkspaceEngineCheckpoint } = await import("/src/sync/workspaceEngineCheckpoint.ts")
    const state = (await import("/src/test/stateFixture.ts")).useTincanban()
    const checkpoint = (await readWorkspaceEngineCheckpoint(state.activeWorkspace.id))!
    const inspect = (bytes: string) => evaluateWorkspaceInWorker(checkpoint.configuration, "null", bytes,
      '{"type":"inspectEditor"}', Date.now())
    let rejected = false
    try { await inspect("damaged") }
    catch { rejected = true }
    const recovered = JSON.parse(await inspect(checkpoint.bytes))
    return { rejected, retried: recovered.editorDocument.length > 0 }
  })
  expect(result).toEqual({ rejected: true, retried: true })
  await page.getByRole("searchbox", { name: "Search cards" }).fill("Performance card 54")
  await expect(page.locator(".board .lead-card")).toHaveCount(1)
  await expect(page.getByRole("button", { name: "Open Performance card 54", exact: true })).toBeVisible()
})
