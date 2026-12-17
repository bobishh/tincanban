import { expect, test, type Browser, type BrowserContext, type Page } from "./support/coverage"
import { createJobSearchWorkspace, ensureJobSearchWorkspace } from "./support/workspaces"
import { captureRealIrohNodes, closeLatestRealIrohNode, realIrohNodeOwnership } from "./support/recovery"
import { chooseAttachment } from "./support/attachmentPicker"

async function addLead(page: Page, company: string) {
  await ensureJobSearchWorkspace(page)
  await page.getByRole("button", { name: /Add lead to/ }).first().click()
  await page.getByLabel("Company *").fill(company)
  await page.getByLabel("Role *").fill("Engineer")
  await page.getByRole("button", { name: "Create item" }).click()
  await page.getByRole("button", { name: "Close detail" }).click()
}

async function pairWorkspace(host: Page, guest: Page) {
  await ensureJobSearchWorkspace(host)
  await host.getByRole("button", { name: "Sync", exact: true }).click()
  const hostDialog = host.getByRole("dialog", { name: "Device sync" })
  await hostDialog.getByRole("button", { name: "Add someone" }).click()
  await hostDialog.getByRole("button", { name: "Generate link" }).click()
  const invite = await hostDialog.getByLabel("Pairing link").inputValue()
  await guest.goto(invite)
  const guestDialog = guest.getByRole("dialog", { name: "Device sync" })
  await guestDialog.getByRole("button", { name: "Accept and join" }).click()
  await host.getByLabel("Participant role").selectOption("editor")
  await host.getByRole("button", { name: "Approve access" }).click()
  await expect(guestDialog.getByText(/Connected to/i)).toBeVisible({ timeout: 30_000 })
  await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })
  await expect(guest.getByLabel("Workspace role: editor")).toBeVisible()
  if (await guestDialog.isVisible()) await guestDialog.getByRole("button", { name: "Close", exact: true }).first().click()
  if (await hostDialog.isVisible()) await hostDialog.getByRole("button", { name: "Close", exact: true }).first().click()
  return invite
}

async function isolatedContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext()
  await context.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
  return context
}

async function journalChangeIds(page: Page, workspaceId: string): Promise<string[]> {
  return page.evaluate(async id => {
    const { causalEvidence } = await import("/e2e/support/causalPeer.ts")
    const { authorizationEvidence } = await causalEvidence(id)
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { deviceId } = app.getCurrentProfile()!.device
    return authorizationEvidence.filter(record => record.signed.payload.deviceId === deviceId)
      .flatMap(record => record.signed.payload.hashes).sort()
  }, workspaceId)
}

test("Given an active shared board, when joining another board, then the original board still receives updates", async ({ browser, page }) => {
  test.setTimeout(120_000)
  const guestContext = await isolatedContext(browser), secondContext = await isolatedContext(browser)
  const guest = await guestContext.newPage(), secondOwner = await secondContext.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/"), secondOwner.goto("/")])
    await pairWorkspace(page, guest)
    const firstId = await page.evaluate(async () => (await import("/src/localDb.ts")).readLocal("tincanban.active_workspace_id"))
    expect(firstId).toBeTruthy()
    await createJobSearchWorkspace(secondOwner, "Second board")
    await pairWorkspace(secondOwner, guest)
    await guest.getByRole("button", { name: "Open workspaces" }).click()
    await guest.getByRole("dialog", { name: "Workspaces" }).locator(`.workspace-item[data-workspace-id="${firstId}"] .workspace-switch`).click()
    await addLead(page, "Original board remains connected")
    try { await expect(guest.getByRole("button", { name: "Open Original board remains connected — Engineer" })).toBeVisible({ timeout: 30_000 }) }
    catch (error) {
      for (const [label, tab] of [["guest", guest], ["original-owner", page], ["second-owner", secondOwner]] as const) {
        const diagnostics = await tab.evaluate(async () => {
          const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
          const { peerStore } = await import("/src/app/peer/peerStore.ts")
          return { trace: meshTraceSnapshot(), credentials: (await peerStore.listWorkspaceCredentials()).map(item => item.workspaceId) }
        })
        console.error("Multi-board diagnostic", label, JSON.stringify(diagnostics))
      }
      throw error
    }
  } finally { await Promise.all([guestContext.close(), secondContext.close()]) }
})

test("Given a paired editor, when departure storage fails then retries, authority retires only after receipt", async ({ browser, page }) => {
  test.setTimeout(120_000)
  const context = await isolatedContext(browser)
  const guest = await context.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/")])
    await pairWorkspace(page, guest)
    await guest.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = guest.getByRole("dialog", { name: "Device sync" })
    await dialog.getByRole("button", { name: "Leave mesh", exact: true }).click()
    await guest.evaluate(async () => (await import("/src/storage.ts")).setStorageFailureHookForTest(true))
    try {
      await dialog.getByRole("button", { name: "Leave mesh, keep copy" }).click()
      await expect(dialog.getByRole("alert")).toContainText("Storage failure injected")
      await expect(guest.getByLabel("Workspace role: editor")).toBeVisible()
    } finally {
      await guest.evaluate(async () => (await import("/src/storage.ts")).setStorageFailureHookForTest(false))
    }
    await dialog.getByRole("button", { name: "Leave mesh, keep copy" }).click()
    try { await expect(guest.getByLabel("Workspace role: editor")).toHaveCount(0, { timeout: 30_000 }) }
    catch (error) {
      const diagnostic = await guest.evaluate(async () => {
        const { useTincanban } = await import("/src/state.ts")
        const { readWorkspaceRevisionRecord, readWorkspaceAdmission } = await import("/src/storageJournal.ts")
        const { evaluateWorkspaceInWorker } = await import("/src/runtime/workspaceEngineWorkerClient.ts")
        const id = useTincanban().activeWorkspace.id, row = await readWorkspaceRevisionRecord(id), checkpoint = row?.workspaceEngine
        const status = checkpoint ? JSON.parse(await evaluateWorkspaceInWorker(checkpoint.configuration, "null", checkpoint.bytes,
          JSON.stringify({ type: "inspectDeparture" }), Date.now())) : null
        return { recoveryPending: row?.recoveryPending, hasAuthorityIntent: Boolean(row?.authorityIntent),
          departure: status?.departure?.state ?? null, admission: Boolean(await readWorkspaceAdmission(id)),
          alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent) }
      })
      console.error("Departure diagnostic", JSON.stringify(diagnostic))
      throw error
    }
    await guest.reload()
    await expect(guest.getByLabel("Workspace role: editor")).toHaveCount(0)
    await expect(guest.getByLabel("Workspace role: visitor")).toBeVisible()
    await guest.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(dialog.getByRole("button", { name: "Remove local copy", exact: true })).toBeVisible()
  } finally { await context.close() }
})

test("Given an editor leaves, the remaining owner retains its source attachment", async ({ browser, page }) => {
  test.setTimeout(120_000)
  const context = await isolatedContext(browser)
  const guest = await context.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/")])
    await pairWorkspace(page, guest)
    await addLead(guest, "Departing attachment")
    await guest.getByRole("button", { name: "Open Departing attachment — Engineer" }).click()
    const item = guest.getByRole("dialog", { name: "Item overview" })
    await chooseAttachment(guest, item, { name: "departure.txt", mimeType: "text/plain", buffer: Buffer.from("Departure source attachment") })
    const attachment = item.getByRole("form", { name: "Attach document" })
    await attachment.getByLabel("Title").fill("Departure file")
    await attachment.getByRole("button", { name: "Attach" }).click()
    await item.getByRole("button", { name: "Close detail", exact: true }).click()
    await expect(page.getByRole("button", { name: "Open Departing attachment — Engineer" })).toBeVisible({ timeout: 30_000 })
    await guest.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = guest.getByRole("dialog", { name: "Device sync" })
    await dialog.getByRole("button", { name: "Leave mesh", exact: true }).click()
    await dialog.getByRole("button", { name: "Leave mesh, keep copy" }).click()
    await expect(guest.getByLabel("Workspace role: editor")).toHaveCount(0, { timeout: 30_000 })
    await context.close()
    await page.getByRole("button", { name: "Open Departing attachment — Engineer" }).click()
    const retained = page.getByRole("dialog", { name: "Item overview" })
    await retained.getByRole("tab", { name: "Materials", exact: true }).click()
    await retained.getByRole("group", { name: "Departure file" }).getByRole("button", { name: "Preview" }).click()
    await expect(page.getByRole("dialog", { name: "Document preview" }).getByText("Departure source attachment", { exact: true })).toBeVisible()
  } finally { await context.close() }
})

test("Given an editor accepts ownership, when transfer commits, then only the new owner has administrative rights", async ({ browser, page }) => {
  test.setTimeout(120_000)
  const context = await isolatedContext(browser)
  const guest = await context.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/")])
    await pairWorkspace(page, guest)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Device sync" })
    const editor = dialog.locator(".mesh-member").filter({ hasText: "editor" })
    await editor.locator("summary").click()
    await editor.getByRole("button", { name: "Transfer ownership" }).click()
    await expect(guest.getByLabel("Workspace role: owner")).toBeVisible({ timeout: 30_000 })
    await expect(page.getByLabel("Workspace role: owner")).toHaveCount(0)
    await addLead(guest, "New owner writes")
    try { await expect(page.getByRole("button", { name: "Open New owner writes — Engineer" })).toBeVisible({ timeout: 30_000 }) }
    catch (error) {
      for (const [label, tab] of [["former-owner", page], ["new-owner", guest]] as const) {
        const trace = await tab.evaluate(async () => (await import("/src/diagnostics/meshTrace.ts")).meshTraceSnapshot())
        console.error("Transfer delivery diagnostic", label, JSON.stringify(trace))
      }
      throw error
    }
  } finally { await context.close() }
})

test("Given paired browsers, when a lead changes, then the workspace journal delivers the durable update without gossip", { tag: "@live-distributed" }, async ({ browser, page }) => {
  test.setTimeout(90_000)
  const context = await isolatedContext(browser)
  const guest = await context.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/")])
    await pairWorkspace(page, guest)
    const handoffTrace = await page.evaluate(async () => {
      const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
      return meshTraceSnapshot().filter(event => event.event === "live.session.failed")
    })
    expect(handoffTrace.filter(event => String(event.reason ?? "").includes("mesh-handoff-confirmed")), JSON.stringify(handoffTrace)).toHaveLength(0)
    await addLead(page, "Workspace journal delivery")

    await expect(guest.getByRole("button", { name: "Open Workspace journal delivery — Engineer" })).toBeVisible({ timeout: 30_000 })
    await test.step("Retry the same peer update after a failed durable write", async () => {
      await guest.evaluate(async () => {
        const { setStorageFailureHookForTest } = await import("/src/storage.ts")
        const { clearMeshTrace } = await import("/src/diagnostics/meshTrace.ts")
        clearMeshTrace()
        setStorageFailureHookForTest(true)
      })
      const delivered = guest.getByRole("button", { name: "Open Durable retry — Engineer", exact: true })
      try {
        await addLead(page, "Durable retry")
        await expect.poll(() => guest.evaluate(async () => {
          const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
          return meshTraceSnapshot().some(event => event.event === "peer.ingress.failed" &&
            event.reason === "Storage failure injected")
        }), { timeout: 20_000 }).toBe(true)
        await expect(delivered).toHaveCount(0)
      } finally {
        await guest.evaluate(async () => (await import("/src/storage.ts")).setStorageFailureHookForTest(false))
      }
      await expect(delivered).toBeVisible({ timeout: 30_000 })
      await expect(delivered).toHaveCount(1)
    })
    const gossipEvents = await page.evaluate(async () => {
      const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
      return meshTraceSnapshot().filter(event => event.event.startsWith("gossip.")).map(event => event.event)
    })
    expect(gossipEvents).toEqual([])
  } finally { await context.close() }
})

test("Given a paired editor, when its actual Iroh node closes unexpectedly, then a fresh node reconnects and syncs without reload or pairing", async ({ browser }) => {
  test.setTimeout(120_000)
  const hostContext = await isolatedContext(browser)
  const guestContext = await isolatedContext(browser)
  const host = await hostContext.newPage()
  const guest = await guestContext.newPage()
  try {
    await Promise.all([captureRealIrohNodes(host), captureRealIrohNodes(guest)])
    await Promise.all([host.goto("/"), guest.goto("/")])
    await pairWorkspace(host, guest)
    await guest.evaluate(() => { (window as Window & { __TINCANBAN_RECOVERY_SENTINEL__?: string }).__TINCANBAN_RECOVERY_SENTINEL__ = "still-running" })
    const ownershipBeforeClose = await realIrohNodeOwnership(guest)
    expect(ownershipBeforeClose.created).toBeGreaterThan(0)
    const before = await guest.evaluate(async () => {
      const { clearMeshTrace, meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
      const endpoint = meshTraceSnapshot().findLast(event => event.event === "node.started")?.endpoint
      clearMeshTrace()
      return { endpoint, href: window.location.href }
    })

    await closeLatestRealIrohNode(guest, before.endpoint)

    await expect.poll(async () => (await realIrohNodeOwnership(guest)).created, { timeout: 45_000 })
      .toBe(ownershipBeforeClose.created + 1)
    await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 45_000 })
    await expect(guest.getByLabel("Workspace role: editor")).toBeVisible()
    expect(await guest.evaluate(() => window.location.href)).toBe(before.href)
    expect(await guest.evaluate(() => (window as Window & { __TINCANBAN_RECOVERY_SENTINEL__?: string }).__TINCANBAN_RECOVERY_SENTINEL__)).toBe("still-running")

    await addLead(host, "After actual node recovery")
    await expect(guest.getByRole("button", { name: "Open After actual node recovery — Engineer" })).toBeVisible({ timeout: 30_000 })
    await addLead(guest, "Recovered node sends")
    await expect(host.getByRole("button", { name: "Open Recovered node sends — Engineer" })).toBeVisible({ timeout: 30_000 })

    const after = await guest.evaluate(async () => {
      const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
      return meshTraceSnapshot()
    })
    expect(after.filter(event => event.event === "peer.session.detach")).toHaveLength(1)
    expect(after.filter(event => event.event === "peer.session.attach")).toHaveLength(1)
  } finally {
    await Promise.all([hostContext.close(), guestContext.close()])
  }
})

test("Given a paired editor goes offline, when both sides edit and it comes online, then persisted changes converge without reloading", async ({ browser }) => {
  test.setTimeout(120_000)
  const hostContext = await isolatedContext(browser)
  const guestContext = await isolatedContext(browser)
  const host = await hostContext.newPage()
  const guest = await guestContext.newPage()
  try {
    await Promise.all([host.goto("/"), guest.goto("/")])
    await pairWorkspace(host, guest)
    await expect(host.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })
    console.log("Offline convergence: paired")

    const before = await Promise.all([host, guest].map((target, index) => target.evaluate(async sentinel => {
      const current = window as Window & { __TINCANBAN_RECONNECT_SENTINEL__?: string }
      current.__TINCANBAN_RECONNECT_SENTINEL__ = sentinel
      const { readLocal } = await import("/src/localDb.ts")
      const profile = JSON.parse((await readLocal("tincanban.local_profile.v1"))!) as { identity: { personId: string } }
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const workspaceId = useTincanban().getActiveDoc()!.id
      const { clearMeshTrace } = await import("/src/diagnostics/meshTrace.ts")
      clearMeshTrace()
      return { sentinel, personId: profile.identity.personId, workspaceId }
    }, `reconnect-${index}`)))
    expect(before[0].workspaceId).toBe(before[1].workspaceId)
    const guestJournalBefore = await journalChangeIds(guest, before[1].workspaceId)

    await guestContext.setOffline(true)
    await expect(guest.getByLabel("Mesh offline")).toBeVisible({ timeout: 20_000 })
    console.log("Offline convergence: offline")

    await addLead(guest, "Guest queued offline")
    console.log("Offline convergence: guest edit saved")
    await addLead(host, "Host queued remotely")
    console.log("Offline convergence: owner edit saved")
    const guestJournalOffline = await journalChangeIds(guest, before[1].workspaceId)
    expect(guestJournalOffline.length).toBeGreaterThan(guestJournalBefore.length)

    await guestContext.setOffline(false)
    console.log("Offline convergence: online")
    await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 35_000 })
    await expect(host.getByLabel("Mesh connected")).toBeVisible({ timeout: 35_000 })
    await expect(host.getByRole("button", { name: "Open Guest queued offline — Engineer" })).toBeVisible({ timeout: 30_000 })
    await expect(guest.getByRole("button", { name: "Open Host queued remotely — Engineer" })).toBeVisible({ timeout: 30_000 })

    const after = await Promise.all([host, guest].map(target => target.evaluate(async () => {
      const current = window as Window & { __TINCANBAN_RECONNECT_SENTINEL__?: string }
      const { readLocal } = await import("/src/localDb.ts")
      const profile = JSON.parse((await readLocal("tincanban.local_profile.v1"))!) as { identity: { personId: string } }
      const { meshTraceSnapshot } = await import("/src/diagnostics/meshTrace.ts")
      return { sentinel: current.__TINCANBAN_RECONNECT_SENTINEL__, personId: profile.identity.personId,
        trace: meshTraceSnapshot() }
    })))
    expect(after.map(value => value.sentinel)).toEqual(before.map(value => value.sentinel))
    expect(after.map(value => value.personId)).toEqual(before.map(value => value.personId))
    await expect(host.getByLabel("Workspace role: owner")).toBeVisible()
    await expect(guest.getByLabel("Workspace role: editor")).toBeVisible()

    expect(after[1].trace.some(event => event.event === "node.shutdown"), JSON.stringify(after[1].trace)).toBe(false)
    expect(after[1].trace.some(event => event.event === "run.start"), JSON.stringify(after[1].trace)).toBe(false)

    // The local change remains in the workspace journal after its peer acknowledges it.
    const guestJournalAfter = await journalChangeIds(guest, before[1].workspaceId)
    expect(guestJournalAfter).toEqual(guestJournalOffline)
  } finally {
    await Promise.all([hostContext.close(), guestContext.close()])
  }
})

test("Given an editor has synced changes, when owner removes access, then writes stop and a new peer retains accepted history", async ({ browser, page }) => {
  test.setTimeout(100_000)
  await page.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
  const guestContext = await isolatedContext(browser)
  const freshContext = await isolatedContext(browser)
  const guest = await guestContext.newPage()
  try {
    await Promise.all([page.goto("/"), guest.goto("/")])
    await pairWorkspace(page, guest)
    await addLead(guest, "Accepted editor history")
    await expect(page.getByRole("button", { name: "Open Accepted editor history — Engineer" })).toBeVisible({ timeout: 20_000 })
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const settings = page.getByRole("dialog", { name: "Device sync" })
    const editor = settings.locator(".mesh-member").filter({ hasText: "editor" })
    await editor.locator("summary").click()
    await editor.getByRole("button", { name: "Remove participant", exact: true }).click()
    const confirmation = settings.getByRole("region", { name: "Remove participant confirmation" })
    await expect(confirmation).toContainText("all their devices")
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(guest.getByRole("button", { name: /Add lead to/ }).first()).toBeVisible()
    await editor.getByRole("button", { name: "Remove participant", exact: true }).click()
    await confirmation.getByRole("button", { name: "Remove participant and all devices", exact: true }).click()
    await expect(confirmation).toHaveCount(0)
    await expect(guest.getByLabel("Not in mesh")).toBeVisible({ timeout: 20_000 })

    await expect(guest.getByRole("button", { name: /Add lead to/ })).toHaveCount(0)
    await settings.getByRole("button", { name: "Close", exact: true }).click()
    const fresh = await freshContext.newPage()
    await pairWorkspace(page, fresh)
    await expect(fresh.getByRole("button", { name: "Open Accepted editor history — Engineer" })).toBeVisible()
    await addLead(fresh, "New editor after revocation")
    await expect(page.getByRole("button", { name: "Open New editor after revocation — Engineer" })).toBeVisible({ timeout: 20_000 })
  } finally {
    await Promise.all([guestContext.close(), freshContext.close()])
  }
})

