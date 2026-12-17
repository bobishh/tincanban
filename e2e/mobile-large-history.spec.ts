import { checkpointReads, traceCheckpointReads } from "./support/checkpointReads"
import { expect, test } from "./support/coverage"
import { createJobSearchWorkspace } from "./support/workspaces"

test("Given a mobile board with over 312k signed operations, When cold loading and retrying a failed access update, Then the saved card remains available", async ({ page }, info) => {
  await traceCheckpointReads(page)
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    const NativeWorker = Worker
    const names: string[] = []
    ;(window as Window & { __policyWorkers?: string[] }).__policyWorkers = names
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name?.startsWith("workspace-")) names.push(options.name)
      }
    }
  })
  await page.goto("/")
  await createJobSearchWorkspace(page, "Mobile history")
  const fixture = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.whenReady()
    const doc = app.getActiveDoc()!
    const lead = Object.values(doc.entities).find(entity => entity.kind === "column" && entity.title === "Lead")!
    await app.executeCommandAsync({ kind: "createItem", id: "mobile-history-card", parentId: lead.id,
      title: "Memory check — Engineer", body: "Description line.\n".repeat(18400) })
    const saved = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    return { workspaceId: saved.id, heads: A.getHeads(saved).sort(), operations: A.getChangesMetaSince(saved, []).reduce((count, change) => count + change.maxOp - change.startOp + 1, 0) }
  })
  expect(fixture.operations).toBeGreaterThan(312_000)
  const started = Date.now()
  await page.reload()
  const card = page.locator('[data-item-id="mobile-history-card"]')
  await expect(card).toBeVisible({ timeout: 30_000 })
  const visibleMs = Date.now() - started
  await expect(card).toContainText("Memory check")
  // Current authority allows opening the admitted projection directly.
  await expect(page.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled({ timeout: 30_000 })
  expect(await page.evaluate(() => (window as Window & { __policyWorkers?: string[] }).__policyWorkers))
    .toContain("workspace-document")
  expect(await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { workspaceEditorHistoryPressure } = await import("/src/workspaceEditorDocument.ts")
    return workspaceEditorHistoryPressure(useTincanban().getActiveDoc()!)
  })).toEqual({ ordinary: false, compacted: false })
  const cold = await checkpointReads(page)
  await info.attach("cold-editor", { body: JSON.stringify({ visibleMs, ...cold }), contentType: "application/json" })
  expect(cold).toEqual({ editor: 1, fullRows: 0, replays: [] })
  // Current authority reuses the engine checkpoint without a write. Make its
  // cached fingerprint stale so reclassification must persist an update.
  await page.evaluate(async workspaceId => {
    const { staleFixtureWorkspaceAuthority } = await import("/e2e/support/nativeDocument.ts")
    await staleFixtureWorkspaceAuthority(workspaceId)
    ;(window as Window & { __TINCANBAN_INJECT_STORAGE_FAILURE__?: boolean }).__TINCANBAN_INJECT_STORAGE_FAILURE__ = true
  }, fixture.workspaceId)
  const failure = await page.evaluate(async workspaceId => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    try { await useTincanban().switchWorkspace(workspaceId); return "unexpected success" }
    catch (error) { return String(error) }
  }, fixture.workspaceId)
  expect(failure).toMatch(/Storage failure injected/)
  await expect(card).toBeVisible()
  expect(await page.evaluate(async workspaceId => {
    const { defaultStorage } = await import("/src/storage.ts")
    return (await defaultStorage.readAdmittedEditorState(workspaceId)).current
  }, fixture.workspaceId)).toBe(false)
  await page.evaluate(async workspaceId => {
    delete (window as Window & { __TINCANBAN_INJECT_STORAGE_FAILURE__?: boolean }).__TINCANBAN_INJECT_STORAGE_FAILURE__
    await (await import("/src/test/stateFixture.ts")).useTincanban().switchWorkspace(workspaceId)
  }, fixture.workspaceId)
  const restarted = Date.now()
  await page.reload()
  await expect(card).toBeVisible({ timeout: 30_000 })
  const reopenedMs = Date.now() - restarted
  expect(await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    await app.whenReady()
    return (await app.readWorkspaceHeads(app.activeWorkspace.id)).sort()
  })).toEqual(fixture.heads)
  const reopened = await checkpointReads(page)
  await info.attach("reopened-editor", { body: JSON.stringify({ visibleMs: reopenedMs, ...reopened }), contentType: "application/json" })
  expect(reopened).toEqual(cold)
  await page.screenshot({ path: info.outputPath("mobile-large-history.png") })
})
