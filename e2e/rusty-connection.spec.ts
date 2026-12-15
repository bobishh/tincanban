import { expect, test, type BrowserContext, type Page, type Request } from "./support/coverage"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { spawn, type ChildProcess } from "node:child_process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expectFaviconColor } from "./support/favicon"
import { addJobSearchLead, createJobSearchWorkspace } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"
import { approveRustyForFixture } from "./support/identityRustyFixture"

async function connectFixtureBoard(page: Page, origin: string) {
  await approveRustyForFixture(page, origin)
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const panel = page.getByRole("region", { name: "Rusty", exact: true })
  await panel.getByLabel("Address", { exact: true }).fill(origin)
  await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
  const server = panel.getByRole("listitem").filter({ has: page.getByText(origin, { exact: true }) })
  await expect(server.getByText("Synced", { exact: true }))
    .toBeVisible({ timeout: 30_000 })
  await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
}

test("Given a connected board from before engine checkpoints, when it reopens, then Rusty resumes automatically from the saved history", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(75_000)
  await page.goto("/")
  await createJobSearchWorkspace(page, "Legacy Rusty board")
  await addJobSearchLead(page, "Saved before migration")
  const rusty = await startRustyService({}, baseURL!)
  let reopened: BrowserContext | undefined
  try {
    await connectFixtureBoard(page, rusty.origin)
    const objects = (url: URL) => url.origin === rusty.origin && /^\/v2\/scopes\/[^/]+\/objects\//.test(url.pathname)
    await page.route(objects, route => route.request().method() === "PUT" ? route.abort() : route.continue())
    await addJobSearchLead(page, "Saved only on this device")
    await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { openWorkspaceJournal, requestResult, transactionDone } = await import("/src/storageJournal.ts")
      const { saveLegacyFixtureSnapshot } = await import("/e2e/support/nativeDocument.ts")
      const app = useTincanban(), workspace = app.activeWorkspace.id
      await saveLegacyFixtureSnapshot(workspace, app.getCurrentProfile()!)
      const db = await openWorkspaceJournal()
      const transaction = db.transaction("revisions")
      const done = transactionDone(transaction)
      const row = await requestResult(transaction.objectStore("revisions").get(workspace))
      await done
      if (!row || row.workspaceEngine) throw new Error("The fixture must have only the legacy workspace revision")
    })
    const boardUrl = page.url()
    const storageState = await context.storageState({ indexedDB: true })
    await page.close()
    reopened = await browser.newContext({ storageState })
    const restored = await reopened.newPage()
    await restored.goto(boardUrl)
    await expect(restored.getByRole("button", { name: "Open Saved before migration — Engineer", exact: true })).toBeVisible({ timeout: 25_000 })
    await expect(restored.getByRole("button", { name: "Open Saved only on this device — Engineer", exact: true })).toBeVisible()
    await restored.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = restored.getByRole("dialog", { name: "Device sync" })
    await expect(dialog.getByRole("status", { name: "Board freshness" })).toHaveText(/^Rusty checked /, { timeout: 15_000 })
    await expect(dialog.getByRole("region", { name: "Rusty", exact: true }).getByText("Synced", { exact: true })).toBeVisible()
  } finally { await reopened?.close(); await rusty.close() }
})

test.describe("Rusty-only archived history", () => {
  test("Given two archived generations, when a cold browser copies them to a new Rusty, then another cold browser can restore the original card", async ({ page, context, browser, baseURL }) => {
    test.setTimeout(180_000)
    await page.goto("/")
    await createJobSearchWorkspace(page, "Rusty history fixture")
    const rusty = await startRustyService({}, baseURL!)
    let replacement: Awaited<ReturnType<typeof startRustyService>> | undefined
    let restored: BrowserContext | undefined
    let replaced: BrowserContext | undefined
    try {
      await connectFixtureBoard(page, rusty.origin)
      const boardUrl = page.url()
      const board = await page.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const { privateReplicaStateStorageKey } = await import("/src/sync/privateReplicaRepository.ts")
        const app = useTincanban()
        const workspaceId = app.activeWorkspace.id, personId = app.getCurrentProfile()!.identity.personId
        return { workspaceId, replicaKey: privateReplicaStateStorageKey(personId) }
      })
      const credentials = await context.storageState({ indexedDB: true })
      retainOnlyWorkspaceAccess(credentials, baseURL!, board.replicaKey)
      let archiveUploads = 0, scopeChecks = 0
      page.on("request", request => {
        const url = new URL(request.url())
        if (url.origin !== rusty.origin || !url.pathname.startsWith("/v2/scopes/")) return
        if (request.method() === "PUT" && url.pathname.includes("/archives/")) archiveUploads++
        if (request.method() === "GET" && url.pathname.endsWith("/authority/status")) scopeChecks++
      })
      await addJobSearchLead(page, "Rusty history card")
      const fixture = { workspaceId: board.workspaceId, origin: rusty.origin }
      await archiveFixtureRole(page, fixture, "Engineer", "Second version")
      await archiveFixtureRole(page, fixture, "Second version", "Latest version")
      await expect.poll(() => historyFixtureGenerations(page, board.workspaceId, rusty.origin, true), { timeout: 90_000 }).toBe(2)
      expect(archiveUploads).toBeGreaterThan(20)
      expect(scopeChecks).toBeLessThan(archiveUploads)

      await page.close()
      await rusty.restart()
      restored = await browser.newContext({ storageState: credentials })
      await restored.addInitScript(() => {
        const send = Worker.prototype.postMessage
        Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
          const job = message as { kind?: string; request?: { kind?: string; action?: string } }
          if (job?.kind === "rusty-history-backup") sessionStorage.setItem("rusty-history-backup-worker", "used")
          if (job?.request?.kind === "workspace-engine" && job.request.action) {
            const event = JSON.parse(job.request.action).event?.type
            if (event === "mirrorObject" || event === "tickMirror") sessionStorage.setItem(`workspace-engine-${event}`, "used")
          }
          Reflect.apply(send, this, [message, ...args])
        }
      })
      await restored.routeWebSocket("**/*", socket => socket.close())
      const sender = await restored.newPage()
      await sender.goto(boardUrl)
      await expect(sender.getByRole("button", { name: "Open Rusty history card — Latest version", exact: true })).toBeVisible({ timeout: 60_000 })
      await expect.poll(() => historyFixtureGenerations(sender, board.workspaceId, rusty.origin, false), { timeout: 30_000 }).toBe(2)
      expect(await sender.evaluate(() => sessionStorage.getItem("workspace-engine-mirrorObject"))).toBe("used")

      replacement = await startRustyService({}, baseURL!)
      const replacementOrigin = replacement.origin
      await sender.getByRole("button", { name: "Sync", exact: true }).click()
      const oldMirror = sender.getByRole("region", { name: "Rusty", exact: true })
      await oldMirror.locator("summary", { hasText: "Connection settings" }).click()
      await oldMirror.getByRole("button", { name: "Disconnect this board", exact: true }).click()
      await expect(oldMirror.getByText("Not connected", { exact: true })).toBeVisible({ timeout: 30_000 })
      await sender.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
      await connectFixtureBoard(sender, replacementOrigin)
      await expect.poll(() => historyFixtureGenerations(sender, board.workspaceId, replacementOrigin, true), { timeout: 90_000 }).toBe(2)
      expect(await sender.evaluate(() => sessionStorage.getItem("rusty-history-backup-worker"))).toBe("used")
      expect(await sender.evaluate(() => sessionStorage.getItem("workspace-engine-tickMirror"))).toBe("used")
      const replacementCredentials = await restored.storageState({ indexedDB: true })
      retainOnlyWorkspaceAccess(replacementCredentials, baseURL!, board.replicaKey, replacementOrigin)
      await restored.close()
      restored = undefined
      await rusty.close()

      replaced = await browser.newContext({ storageState: replacementCredentials })
      await replaced.routeWebSocket("**/*", socket => socket.close())
      const cold = await replaced.newPage()
      let archiveRequests = 0
      cold.on("request", request => {
        const url = new URL(request.url())
        if (request.method() === "GET" && url.origin === replacementOrigin && url.pathname.includes("/archives/")) archiveRequests++
      })
      await cold.goto(boardUrl)
      await cold.getByRole("button", { name: "Open Rusty history card — Latest version", exact: true }).click({ timeout: 60_000 })
      await expect.poll(() => historyFixtureGenerations(cold, board.workspaceId, replacementOrigin, false), { timeout: 30_000 }).toBe(2)
      const detail = cold.getByRole("dialog", { name: "Item overview", exact: true })
      await detail.getByRole("tab", { name: "History", exact: true }).click()
      const history = detail.getByRole("region", { name: "Item history", exact: true })
      const original = history.locator(".item-history-entry").filter({ hasText: "Create item" })
      const earlier = history.getByRole("button", { name: "Load earlier history", exact: true })
      for (let pass = 0; pass < 4 && !await original.count(); pass++) {
        await earlier.click()
        await expect(history.getByRole("status").filter({ hasText: "Reading archived versions…" })).toHaveCount(0, { timeout: 30_000 })
        await expect(history.getByRole("alert")).toHaveCount(0)
      }
      await original.getByRole("button", { name: "Restore this version", exact: true }).click()
      const restoredVersion = history.getByText("Version restored", { exact: true })
      await expect(restoredVersion.or(history.getByRole("alert"))).toBeVisible({ timeout: 30_000 })
      await expect(restoredVersion).toBeVisible()
      await expect(cold.getByRole("button", { name: "Open Rusty history card — Engineer", exact: true, includeHidden: true })).toBeAttached()
      expect(archiveRequests).toBeGreaterThan(0)
    } finally {
      await replaced?.close()
      await restored?.close()
      await replacement?.close()
      await rusty.close()
    }
  })
})

async function historyFixtureGenerations(page: Page, workspaceId: string, origin: string, requireUpload: boolean) {
  return page.evaluate(async ({ workspaceId, origin, requireUpload }) => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
    const { createPeerHistoryBackupRepository } = await import("/src/sync/peerHistoryBackupRepository.ts")
    const app = useTincanban()
    const owner = app.getCurrentProfile()!.identity.personId
    const config = (await getReplicaConfigurations(owner)).find(item => item.workspaceId === workspaceId && item.origin === origin)
    const baselineId = await defaultStorage.readWorkspaceBaselineId(workspaceId)
    if (!config || !baselineId) return 0
    if (!requireUpload) {
      const { createReceivedHistoryBaselineRepository } = await import("/src/sync/receivedHistoryBaselineRepository.ts")
      const repository = createReceivedHistoryBaselineRepository(workspaceId, () => {})
      const records = await repository.readArchiveRecords()
      return records.filter(record => record.state === "active" && record.peerProofs).length
    }
    const backup = await createPeerHistoryBackupRepository(owner, config, () => {}).read(baselineId)
    if (!backup) return 0
    const { createWorkspaceMirrorReplica } = await import("/src/sync/workspaceMirrorReplica.ts")
    const mirror = await createWorkspaceMirrorReplica(app, config, () => {})
    await mirror.flushCurrentSnapshot()
    return backup.entries.length
  }, { workspaceId, origin, requireUpload })
}

async function archiveFixtureRole(page: Page, fixture: { workspaceId: string; origin: string }, from: string, to: string) {
  await page.getByRole("button", { name: `Open Rusty history card — ${from}`, exact: true }).click()
  const detail = page.getByRole("dialog", { name: "Item overview", exact: true })
  await detail.getByRole("button", { name: "Edit", exact: true }).click()
  const edit = page.getByRole("dialog", { name: "Edit item", exact: true })
  await edit.getByLabel("Role *").fill(to)
  await edit.getByRole("button", { name: "Save changes", exact: true }).click()
  await expect(edit).toBeHidden()
  await detail.getByRole("button", { name: "Close detail", exact: true }).click()
  await expect(page.getByRole("button", { name: `Open Rusty history card — ${to}`, exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(async ({ workspaceId, origin }) => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
    const { createWorkspaceMirrorReplica } = await import("/src/sync/workspaceMirrorReplica.ts")
    const app = useTincanban()
    const config = (await getReplicaConfigurations(app.getCurrentProfile()!.identity.personId))
      .find(candidate => candidate.workspaceId === workspaceId && candidate.origin === origin)
    if (!config) throw new Error("Missing Rusty connection for archive fixture")
    const mirror = await createWorkspaceMirrorReplica(app, config, () => {})
    return mirror.sync()
  }, fixture), { timeout: 30_000 }).toBe(true)
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("tab", { name: "Workspace", exact: true }).click()
  const history = settings.getByRole("region", { name: "Workspace history", exact: true })
  await history.getByRole("button", { name: "Archive older history", exact: true }).click()
  const complete = history.getByRole("status").filter({ hasText: "Older history archived" })
  await expect(complete.or(history.getByRole("alert"))).toBeVisible({ timeout: 30_000 })
  await expect(history.getByRole("alert")).toHaveCount(0)
  await settings.getByRole("button", { name: "Dismiss", exact: true }).click()
}

function retainOnlyWorkspaceAccess(state: Awaited<ReturnType<BrowserContext["storageState"]>>, origin: string, replicaKey: string, storageOrigin?: string) {
  const saved = state.origins.find(item => item.origin === origin) as (typeof state.origins)[number] & {
    indexedDB: Array<{ name: string; stores: Array<{ records: Array<{ key?: string; value?: string }> }> }>
  }
  expect(saved).toBeDefined()
  const content = new Set(["tincanban-workspace-state", "tincanban-history-preparations-v1", "tincanban-private-workspace-recovery-v1"])
  saved.indexedDB = saved.indexedDB.filter(database => !content.has(database.name))
  const preference = saved.indexedDB.find(database => database.name === "tincanban-local-state-v1")
    ?.stores.flatMap(store => store.records).find(record => record.key === replicaKey)
  if (!preference?.value) throw new Error("Cold fixture could not locate its replica preference")
  const savedAccess = JSON.parse(preference.value) as { progress: Record<string, unknown>; entries: Array<{ origin: string }> }
  savedAccess.progress = {}
  if (storageOrigin) savedAccess.entries = savedAccess.entries.filter(entry => entry.origin === storageOrigin)
  preference.value = JSON.stringify(savedAccess)
}

test("Given a public board connected directly to Rusty, when an update fails and the owner retries, then keep the public link and resume delivery", async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  await page.goto("/")
  await createJobSearchWorkspace(page, "Public delivery")
  const rusty = await startRustyService({}, baseURL!)
  try {
    await connectFixtureBoard(page, rusty.origin)
    const initialRevision = await page.evaluate(async origin => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { peerStore } = await import("/src/sync/peerStore.ts")
      const { buildPublicBoardDeliveryPolicy } = await import("/src/public/publicDeliveryPolicy.ts")
      const { publishBoardSnapshot } = await import("/src/public/publicationClient.ts")
      const app = useTincanban()
      const document = app.getActiveDoc()!, boardId = app.activeBoard.value!.id, profile = app.getCurrentProfile()!
      if (await peerStore.getWorkspaceCredential(document.id)) throw new Error("The fixture must have no Mesh credential")
      const deliveryPolicy = await buildPublicBoardDeliveryPolicy(profile, document.id, boardId, 1)
      const publication = await publishBoardSnapshot({ origin, boardId, workspaceId: document.id, document, profile,
        action: "publish", expectedRevision: 0, deliveryPolicy })
      return publication.revision
    }, rusty.origin)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    const settings = page.getByRole("dialog", { name: "Settings", exact: true })
    await settings.getByRole("tab", { name: "Workspace", exact: true }).click()
    const publication = settings.getByRole("region", { name: "Public board access" })
    const link = publication.getByRole("link", { name: "Open public board", exact: true })
    await expect(link).toBeVisible({ timeout: 20_000 })
    await expect(publication.getByRole("status").first()).toContainText("Changes sync automatically.")

    const api = `${rusty.origin}/v1/public/boards/**`
    let failUpdates = true
    await page.route(api, route => failUpdates && route.request().method() === "PUT"
      ? route.fulfill({ status: 503, json: { message: "Test publication failure" }, headers: { "access-control-allow-origin": baseURL! } })
      : route.continue())
    await page.evaluate(async () => {
      const app = (await import("/src/test/stateFixture.ts")).useTincanban()
      const column = app.genericColumns.value.find(column => column.title === "Lead")!
      const fields = app.activeBoard.value!.preset!.bindings
      await app.createItemAsync({ title: "Public update", parentId: column.id,
        values: { [fields["field.company"]!]: "Public update", [fields["field.role"]!]: "Engineer" } })
    })
    await expect(publication.getByRole("alert")).toBeVisible({ timeout: 20_000 })
    await expect(publication.getByRole("status").first()).toContainText("Updates paused.")
    await expect(link).toBeVisible()

    failUpdates = false
    await publication.getByRole("button", { name: "Retry", exact: true }).click()
    await expect.poll(async () => Number(await publication.getAttribute("data-public-revision")), { timeout: 20_000 }).toBeGreaterThan(initialRevision)
    await expect(publication.getByRole("status").first()).toContainText("Changes sync automatically.")
  } finally { await rusty.close() }
})

test("Given connected private board storage, when approving inspection from Rusty, then show its checked status without credentials and retain an actionable access failure", async ({ page, context, baseURL }, info) => {
  test.setTimeout(90_000)
  await page.goto("/")
  await createJobSearchWorkspace(page, "Storage inspection board")
  const rusty = await startRustyService({}, baseURL!)
  const service = await context.newPage()
  try {
    await approveRustyForFixture(page, rusty.origin)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const panel = page.getByRole("region", { name: "Rusty", exact: true })
    await panel.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    const secrets = await page.evaluate(async () => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      return (await getPrivateReplicaConfigurations((await bootstrapIdentity()).identity.personId))
        .flatMap(config => [config.readToken, config.writeToken, config.contentKey]).filter(Boolean)
    })
    await service.goto(rusty.origin)
    await service.evaluate(() => {
      const replies: unknown[] = []
      Object.assign(window, { statusReplies: replies })
      window.addEventListener("message", event => { if (event.data?.type === "rusty-status@1") replies.push(event.data) })
    })
    await expect(service.getByText("Storage available", { exact: true })).toBeVisible()
    const approvalEvent = service.waitForEvent("popup")
    await service.getByRole("button", { name: "View my boards", exact: true }).click()
    const approval = await approvalEvent
    const confirmation = approval.getByRole("dialog", { name: "View board storage status" })
    await expect(confirmation.getByText("Storage inspection board", { exact: true })).toBeVisible()
    await expect(service.getByRole("article", { name: "Storage inspection board" })).toHaveCount(0)
    await confirmation.getByRole("button", { name: "Share board status", exact: true }).click()
    const board = service.getByRole("article", { name: "Storage inspection board" })
    await expect(board.getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    const boardId = new URL(page.url()).pathname.split("/")[2]!
    await expect(board.getByRole("link", { name: "Open board", exact: true })).toHaveAttribute("href", `${baseURL}/boards/${boardId}`)
    await expect(service.getByText(/Checked from this browser/)).toBeVisible()
    await service.screenshot({ path: info.outputPath("rusty-board-status.png"), fullPage: true })
    await context.route(`${rusty.origin}/v2/scopes/**`, async route => {
      if (route.request().method() === "GET") await route.fulfill({ status: 403, body: JSON.stringify({ message: "Access revoked for this test" }) })
      else await route.continue()
    })
    const retryEvent = service.waitForEvent("popup")
    await service.getByRole("button", { name: "Refresh board status", exact: true }).click()
    const retry = await retryEvent
    await retry.getByRole("button", { name: "Share board status", exact: true }).click()
    await expect(board.getByText("Access required", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(board.getByText(/owner.*Sync/i)).toBeVisible()
    await service.screenshot({ path: info.outputPath("rusty-board-status-access-required.png"), fullPage: true })
    const replies = await service.evaluate(() => JSON.stringify((window as unknown as { statusReplies: unknown[] }).statusReplies))
    expect(JSON.parse(replies)).toHaveLength(2)
    expect(replies).not.toMatch(/readToken|writeToken|contentKey/)
    for (const secret of secrets) expect(replies).not.toContain(secret)
    const reopened = await context.newPage()
    await reopened.goto((await board.getByRole("link", { name: "Open board", exact: true }).getAttribute("href"))!)
    await expect(reopened.getByRole("heading", { name: /TINCANBAN.*Storage inspection board/ })).toBeVisible()
    await expect(reopened.getByRole("heading", { name: "Board unavailable", exact: true })).toHaveCount(0)
    await reopened.close()
  } finally { await service.close(); await rusty.close() }
})

test("Given a phone reopens a cached board, when Rusty is delayed or unreachable, then keep freshness checks in Sync and the board usable", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(60_000)
  await context.routeWebSocket("**/*", socket => socket.close())
  await page.goto("/")
  await createJobSearchWorkspace(page, "Board freshness")
  await addJobSearchLead(page, "Freshness fixture")
  const rusty = await startRustyService({}, baseURL!)
  let gate = Promise.withResolvers<void>()
  const download = Promise.withResolvers<void>()
  let mobileContext: BrowserContext | undefined
  try {
    await connectFixtureBoard(page, rusty.origin)
    await expect(page.getByRole("img", { name: /^Connected via Rusty/ })).toBeVisible()
    await page.getByRole("button", { name: "Workspace chat", exact: true }).click()
    const chat = page.getByRole("dialog", { name: "Workspace chat", exact: true })
    await expect(chat.getByText("Connected via Rusty", { exact: true })).toBeVisible()
    await chat.getByRole("button", { name: "Close", exact: true }).click()
    const boardUrl = page.url()
    const scope = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const configs = await getReplicaConfigurations((await bootstrapIdentity()).identity.personId)
      const config = configs.find(value => value.purpose !== "identity" && value.origin === origin)
      if (!config) throw new Error("The board has no Rusty scope")
      return config.scopeId
    }, rusty.origin)

    mobileContext = await browser.newContext({ storageState: await context.storageState({ indexedDB: true }),
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    await mobileContext.routeWebSocket("**/*", socket => socket.close())
    const mobile = await mobileContext.newPage()
    let unavailable = false
    const inventory = new RegExp(`/v2/scopes/${scope}/objects\\?after=`)
    await mobile.route(inventory, async route => {
      await gate.promise
      if (unavailable) await route.fulfill({ status: 503, contentType: "application/json",
        headers: { "Access-Control-Allow-Origin": baseURL! }, body: "{}" })
      else await route.continue()
    })
    await mobile.goto(boardUrl)
    const toolbar = mobile.getByRole("region", { name: "tincanban controls" })
    await expect(toolbar.getByRole("status", { name: "Board freshness" })).toHaveCount(0)
    const search = toolbar.getByRole("searchbox", { name: "Search cards" })
    await expect(search).toBeVisible()
    await mobile.getByRole("button", { name: "Menu", exact: true }).click()
    await mobile.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = mobile.getByRole("dialog", { name: "Device sync" })
    const freshness = dialog.getByRole("status", { name: "Board freshness" })
    await expect(freshness).toHaveText("Checking Rusty…")
    const pendingHeight = (await toolbar.boundingBox())!.height
    gate.resolve()
    await expect(freshness).toHaveText(/^Rusty checked \d{2}:\d{2}$/)
    await expect(dialog.locator(".mesh-connection-summary")).toContainText("Connected via Rusty")
    expect((await toolbar.boundingBox())!.height).toBe(pendingHeight)

    gate = Promise.withResolvers<void>()
    await mobile.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })))
    await expect(freshness).toHaveText("Checking Rusty…")
    unavailable = true
    gate.resolve()
    await expect(freshness).toHaveText("Rusty check failed")
    const failedCheck = dialog.getByRole("region", { name: "Rusty", exact: true })
      .getByText("Board: Rusty returned HTTP 503. Retry sync.", { exact: true })
    await expect(failedCheck).toBeVisible()
    await expect(dialog.getByRole("button", { name: "Retry sync", exact: true })).toHaveCount(0)
    await expect(search).toBeVisible()
    expect((await toolbar.boundingBox())!.height).toBe(pendingHeight)
    gate = Promise.withResolvers<void>()
    unavailable = false
    await mobile.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })))
    await expect(freshness).toHaveText("Checking Rusty…")
    await expect(failedCheck).toBeVisible()
    await expect(dialog.locator(".mesh-connection-summary")).toContainText("Checking sync")
    gate.resolve()
    await expect(freshness).toHaveText(/^Rusty checked \d{2}:\d{2}$/)
    await expect(failedCheck).toHaveCount(0)
    await mobile.route(url => url.origin === rusty.origin && url.pathname.startsWith(`/v2/scopes/${scope}/objects/`), async route => {
      if (route.request().method() === "GET") await download.promise
      await route.continue()
    })
    const card = "Open Freshness fixture — Engineer"
    const note = "The new note is present only after admission"
    await page.getByRole("button", { name: card, exact: true }).click()
    const sourceDetail = page.getByRole("dialog", { name: "Item overview" })
    await sourceDetail.getByRole("textbox", { name: "Quick note", exact: true }).fill(note)
    await sourceDetail.getByRole("button", { name: "Add note", exact: true }).click()
    await expect(freshness).toHaveText("Applying updates…", { timeout: 10_000 })
    expect((await toolbar.boundingBox())!.height).toBe(pendingHeight)
    download.resolve()
    await expect(freshness).toHaveText(/^Rusty checked \d{2}:\d{2}$/)
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    await expect(mobile.getByRole("status", { name: "Board freshness" })).toHaveCount(0)
    await mobile.getByRole("button", { name: card, exact: true }).click()
    await expect(mobile.getByRole("dialog", { name: "Item overview" }).getByText(note, { exact: true })).toBeVisible()
  } finally {
    gate.resolve()
    download.resolve()
    await mobileContext?.close()
    await rusty.close()
  }
})

test("Given an authorized cached board, when the personal inventory stalls, then reopening still applies its new card before that request completes", async ({ page, context, browser, baseURL }) => {
  test.setTimeout(75_000)
  await context.routeWebSocket("**/*", socket => socket.close())
  await page.goto("/")
  await createJobSearchWorkspace(page, "Priority board")
  const rusty = await startRustyService({}, baseURL!)
  const releaseProfile = Promise.withResolvers<void>()
  let mobileContext: BrowserContext | undefined
  try {
    await connectFixtureBoard(page, rusty.origin)
    const boardUrl = page.url()
    const scopes = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const configs = await getPrivateReplicaConfigurations((await bootstrapIdentity()).identity.personId)
      return {
        profile: configs.find(config => config.purpose === "identity" && config.origin === origin)?.scopeId,
        board: configs.find(config => config.purpose !== "identity" && config.origin === origin)?.scopeId,
      }
    }, rusty.origin)
    expect(scopes.profile).toBeTruthy()
    expect(scopes.board).toBeTruthy()

    const storageState = await context.storageState({ indexedDB: true })
    await addJobSearchLead(page, "Priority update")
    mobileContext = await browser.newContext({ storageState, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    await mobileContext.routeWebSocket("**/*", socket => socket.close())
    const mobile = await mobileContext.newPage()
    let pendingProfile: Request | undefined
    let boardReads = 0
    await mobile.route(url => url.origin === rusty.origin && url.pathname === `/v2/scopes/${scopes.board}/objects`, async route => {
      if (route.request().method() === "GET") boardReads++
      await route.continue()
    })
    await mobile.route(url => url.origin === rusty.origin && url.pathname === `/v2/scopes/${scopes.profile}/objects`, async route => {
      if (route.request().method() === "GET") {
        pendingProfile ??= route.request()
        await releaseProfile.promise
      }
      await route.continue()
    })
    await mobile.goto(boardUrl)
    await expect.poll(() => Boolean(pendingProfile), { timeout: 10_000 }).toBe(true)
    await expect(mobile.getByRole("button", { name: "Open Priority update — Engineer", exact: true })).toBeVisible({ timeout: 8_000 })
    await mobile.getByRole("button", { name: "Menu", exact: true }).click()
    await mobile.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = mobile.getByRole("dialog", { name: "Device sync" })
    await expect(dialog.getByRole("status", { name: "Board freshness" })).toHaveText(/^Rusty checked /)
    const beforeRetry = boardReads
    await dialog.getByRole("button", { name: "Sync now", exact: true }).click()
    await expect.poll(() => boardReads, { timeout: 5_000 }).toBeGreaterThan(beforeRetry)
    expect(pendingProfile?.failure()).toBeNull()
  } finally {
    releaseProfile.resolve()
    await mobileContext?.close()
    await rusty.close()
  }
})

test("Given an owned board, address-only Rusty connects once and removal waits for server revocation without losing local work", async ({ page, baseURL }, testInfo) => {
  test.setTimeout(90000)
  await page.goto("/")
  await createJobSearchWorkspace(page, "Preserved Jobs")
  const directory = await mkdtemp(join(tmpdir(), "rusty-connect-"))
  let child: ChildProcess | undefined
  const start = async (bind = "127.0.0.1:0") => new Promise<string>((resolveOrigin, reject) => {
    child = spawn(resolve(process.env.TINCANBAN_RUSTY_BINARY ?? "../mesh-lighthouse/target/debug/mesh-lighthouse"), [directory, bind], {
      env: { RUSTY_CORS_ORIGINS: baseURL! },
    })
    const timer = setTimeout(() => reject(new Error("Rusty did not start")), 10000)
    child.stdout?.on("data", chunk => { const address = String(chunk).match(/listening on (127\.0\.0\.1:\d+)/)?.[1]; if (address) { clearTimeout(timer); resolveOrigin(`http://${address}`) } })
    child.once("error", reject)
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Rusty exited ${code}`)) })
  })
  const stop = async () => { const current = child!; const exited = new Promise<void>(done => current.once("exit", () => done())); current.kill("SIGTERM"); await exited; child = undefined }
  try {
    const origin = await start()
    await approveRustyForFixture(page, origin)
    await page.getByRole("button", { name: "Sync", exact: true }).click()

    const panel = page.getByRole("region", { name: "Rusty", exact: true })
    await expect(panel).toHaveCount(1)
    await expect(page.getByRole("heading", { name: /Blind Rusty|Keepers/ })).toHaveCount(0)
    await expect(page.getByLabel("Operator token")).toHaveCount(0)
    await expect(page.getByRole("button", { name: /private.*access/i })).toHaveCount(0)
    await panel.getByLabel("Address", { exact: true }).fill(origin)
    await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(panel.locator(".rusty-server-details time").first()).toBeVisible()
    await expect(page.locator(".brand-mark")).toHaveClass(/is-connected/)
    await expect(page.locator(".brand-mark")).toHaveAttribute("title", /Rusty synced at/)
    await expectFaviconColor(page, "#69db7c")
    await expect(panel.getByLabel("Address", { exact: true })).toHaveValue("")
    await page.setViewportSize({ width: 1600, height: 1100 })
    const syncWindow = page.getByRole("dialog", { name: "Device sync" })
    await syncWindow.getByRole("button", { name: "Maximize window", exact: true }).click()
    await expect.poll(async () => (await syncWindow.boundingBox())!.width).toBeGreaterThan(1500)
    await page.screenshot({ path: testInfo.outputPath("rusty-connected.png") })
    const scope = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const configs = await getReplicaConfigurations((await bootstrapIdentity()).identity.personId)
      const config = configs.find(value => value.origin === origin)
      if (!config) throw new Error("Rusty workspace access missing")
      return config.scopeId
    }, origin)
    const files = await readdir(join(directory, "scopes", scope!, "objects"))
    expect(files.length).toBeGreaterThan(0)
    // Given unchanged board and chat, repeated polling must not append full copies.
    const syncButton = panel.getByRole("button", { name: "Sync now", exact: true })
    await expect(syncButton).toBeEnabled()
    for (let pass = 0; pass < 3; pass++) {
      await syncButton.click()
      await expect(syncButton).toBeDisabled()
      await expect(syncButton).toBeEnabled()
    }
    expect(await readdir(join(directory, "scopes", scope!, "objects"))).toHaveLength(files.length)
    const object = JSON.parse(await readFile(join(directory, "scopes", scope!, "objects", files[0]!), "utf8"))
    expect(Object.keys(object.object).sort()).toEqual(["ciphertext", "keyEpoch", "nonce", "scopeId", "version"])
    expect(JSON.stringify(object)).not.toContain("Preserved Jobs")
    // Queue distinct SDK snapshots above the compaction threshold before owner polling resumes.
    await page.evaluate(async origin => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const { captureWorkspaceMirrorSnapshot } = await import("/src/sync/browserWorkspaceEngine.ts")
      const { withPrivateReplicaOperation } = await import("/src/sync/privateReplicaOperation.ts")
      const { inventoryBlindObjects, uploadBlindObject } = await import("/src/sync/blindClient.ts")
      const app = useTincanban()
      const profile = app.getCurrentProfile()!
      const configs = await getReplicaConfigurations(profile.identity.personId)
      const config = configs.find(value => value.origin === origin)
      if (!config) throw new Error("Rusty workspace access missing")
      await withPrivateReplicaOperation(profile.identity.personId, config, async () => {
        let sequence = (await inventoryBlindObjects(config, 0)).cursor
        for (let copy = 1; copy < 8; copy++) {
          await app.executeCommandAsync({ kind: "renameWorkspace", title: `Preserved Jobs ${copy}` })
          const snapshot = await captureWorkspaceMirrorSnapshot(config.workspaceId, config.scopeId)
          if (!snapshot) throw new Error("Expected an admitted SDK snapshot")
          sequence = (await uploadBlindObject(config, snapshot, crypto.randomUUID(), sequence)).payload.sequence
        }
        await app.executeCommandAsync({ kind: "renameWorkspace", title: "Preserved Jobs" })
      })
    }, origin)
    await syncButton.click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })
    await expect(syncButton).toBeEnabled()
    await expect.poll(() => readdir(join(directory, "scopes", scope!, "objects"))).toHaveLength(1)
    const descriptor = await (await page.request.get(`${origin}/.well-known/mesh-lighthouse`)).json()
    expect(descriptor.capabilities.snapshotCheckpoints.version).toBe(1)
    // A reloaded client behind the compacted prefix admits the replacement through the native path.
    await page.evaluate(async ({ origin, scope }) => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { detachBrowserWorkspaceMirror } = await import("/src/sync/browserWorkspaceEngine.ts")
      const app = useTincanban()
      const workspace = app.activeWorkspace.id
      await detachBrowserWorkspaceMirror(workspace, scope!, () => {
        if (app.activeWorkspace.id !== workspace) throw new Error("Workspace changed")
      })
    }, { origin, scope })
    await page.reload()
    await page.getByRole("button", { name: "Sync", exact: true }).click()

    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })
    expect(await readdir(join(directory, "scopes", scope!, "objects"))).toHaveLength(1)
    await stop()
    await panel.getByRole("button", { name: "Sync now", exact: true }).click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Unavailable", { exact: true })).toBeVisible()
    await expect(panel.locator(".rusty-server-details time").first()).toBeVisible()
    await expect(page.locator(".brand-mark")).toHaveClass(/is-offline/)
    await expect(page.locator(".brand-mark")).toHaveAttribute("title", /Rusty unavailable/)
    await expectFaviconColor(page, "#ff5a36")
    await panel.locator("summary", { hasText: "Connection settings" }).click()
    await panel.getByRole("button", { name: "Disconnect this board", exact: true }).click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Removal pending", { exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath("rusty-removal-pending.png") })
    await page.reload()
    await page.getByRole("button", { name: "Sync", exact: true }).click()

    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Removal pending", { exact: true })).toBeVisible()
    // Losing this board scope must not erase the independently stored Identity scope.
    const serviceKey = await readFile(join(directory, "service-key"))
    await rm(join(directory, "scopes", scope!), { recursive: true, force: true })
    await start(new URL(origin).host)
    expect(await readFile(join(directory, "service-key"))).toEqual(serviceKey)
    // Reload resumes the pending revocation; its background retry can finish before a manual click.
    await expect(panel.getByText("Removal pending", { exact: true })).toHaveCount(0, { timeout: 30_000 })
    await expect(panel.getByText("Not connected", { exact: true })).toBeVisible({ timeout: 30_000 })
    expect(JSON.parse(await readFile(join(directory, "scopes", scope!, "policy.json"), "utf8")).revoked).toBe(true)
    // When the owner reconnects by address, a fresh scope stores the preserved local board.
    await panel.getByRole("button", { name: "Connect", exact: true }).click()
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })
    const newScope = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      return (await getReplicaConfigurations((await bootstrapIdentity()).identity.personId)).find(value => value.origin === origin)?.scopeId
    }, origin)
    expect(newScope).toBeTruthy()
    expect(newScope).not.toBe(scope)
    expect((await readdir(join(directory, "scopes", newScope!, "objects"))).length).toBeGreaterThan(0)
    // Given an operator erases server storage, explicitly abandon frozen local intent before adding fresh scopes.
    await expect(syncButton).toBeEnabled()
    const beforeReset = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const { prepareReplicaCredentialFreeze } = await import("/src/sync/replicaCredentialFreeze.ts")
      const { writeLocal } = await import("/src/localDb.ts")
      const profile = await bootstrapIdentity()
      const configs = (await getPrivateReplicaConfigurations(profile.identity.personId)).filter(config => config.origin === origin)
      await prepareReplicaCredentialFreeze(profile, origin, configs[0]!.servicePublicKey, "retired-test-device", () => {})
      const removalKey = `tincanban.my-device-removals.v1.${profile.identity.personId}`
      const removalRaw = JSON.stringify([{ version: 1, personId: profile.identity.personId, signerDeviceId: profile.device.deviceId,
        deviceId: "retired-test-device", name: "Retired test device", workspaces: {}, origins: { [origin]: { status: "pending", error: "Old epoch" } } }])
      await writeLocal(removalKey, removalRaw)
      return { personId: profile.identity.personId, deviceId: profile.device.deviceId, scopes: configs.map(config => config.scopeId), removalKey, removalRaw }
    }, origin)
    await stop()
    for (const entry of await readdir(directory)) if (entry !== "service-key") await rm(join(directory, entry), { recursive: true, force: true })
    await panel.locator("summary", { hasText: "Connection settings" }).click()
    await panel.getByRole("button", { name: "Forget Rusty on this device", exact: true }).click()
    await panel.getByRole("button", { name: "Cancel", exact: true }).click()
    expect(await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { readReplicaCredentialFreeze } = await import("/src/sync/replicaCredentialFreeze.ts")
      return Boolean(await readReplicaCredentialFreeze((await bootstrapIdentity()).identity.personId, origin))
    }, origin)).toBe(true)
    expect(await page.evaluate(async key => (await import("/src/localDb.ts")).readLocal(key), beforeReset.removalKey)).toBe(beforeReset.removalRaw)
    await panel.getByRole("button", { name: "Forget Rusty on this device", exact: true }).click()
    await panel.getByRole("button", { name: "Confirm forget Rusty", exact: true }).click()
    await expect(panel.getByLabel("Address", { exact: true })).toHaveValue(origin)
    await expect(panel.getByRole("button", { name: "Resume Rusty operation", exact: true })).toHaveCount(0)
    expect(await page.evaluate(async key => JSON.parse((await (await import("/src/localDb.ts")).readLocal(key))!), beforeReset.removalKey)).toEqual([])
    expect(await page.evaluate(async ({ key, raw }) => {
      const { listLocalKeys, readLocal } = await import("/src/localDb.ts")
      for (const archive of (await listLocalKeys()).filter(value => value.startsWith("tincanban.rusty-local-reset.v1."))) {
        const saved = JSON.parse((await readLocal(archive))!) as { records: Array<{ key: string; value: string | null }> }
        if (saved.records.some(record => record.key === key && record.value === raw)) return true
      }
      return false
    }, { key: beforeReset.removalKey, raw: beforeReset.removalRaw })).toBe(true)
    const afterForget = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const profile = await bootstrapIdentity()
      return (await getPrivateReplicaConfigurations(profile.identity.personId))
        .filter(config => config.origin === origin).map(({ purpose, scopeId }) => ({ purpose, scopeId }))
    }, origin)
    expect(afterForget).toEqual([])
    await start(new URL(origin).host)
    expect(await readFile(join(directory, "service-key"))).toEqual(serviceKey)
    await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await page.waitForTimeout(2000)
    const reconnectScopes = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const profile = await bootstrapIdentity()
      return (await getPrivateReplicaConfigurations(profile.identity.personId)).filter(config => config.origin === origin)
        .map(({ purpose, scopeId }) => ({ purpose, scopeId }))
    }, origin)
    expect(reconnectScopes.every(config => !beforeReset.scopes.includes(config.scopeId))).toBe(true)
    await expect(panel.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })
    const afterReset = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getPrivateReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const profile = await bootstrapIdentity()
      const configs = (await getPrivateReplicaConfigurations(profile.identity.personId)).filter(config => config.origin === origin)
      return { personId: profile.identity.personId, deviceId: profile.device.deviceId, scopes: configs.map(config => config.scopeId), purposes: configs.map(config => config.purpose).sort() }
    }, origin)
    expect(afterReset.personId).toBe(beforeReset.personId)
    expect(afterReset.deviceId).toBe(beforeReset.deviceId)
    expect(afterReset.purposes).toEqual(["identity", "workspace"])
    expect(afterReset.scopes.every(scope => !beforeReset.scopes.includes(scope))).toBe(true)
    for (const scope of afterReset.scopes) expect((await readdir(join(directory, "scopes", scope, "objects"))).length).toBeGreaterThan(0)
    await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await expect(page.getByRole("region", { name: "Preserved Jobs", exact: true })).toBeVisible()
  } finally {
    if (child && child.exitCode === null) await stop()
    await rm(directory, { recursive: true, force: true })
  }
})
