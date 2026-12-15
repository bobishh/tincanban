import { expect, test } from "./support/coverage"
import { ensureJobSearchWorkspace } from "./support/workspaces"
import { openSettingsFromSync } from "./support/settingsNavigation"

async function addLead(page: import("@playwright/test").Page, input: { company: string; role: string; priority: string; workMode: string; fit: string }) {
  await ensureJobSearchWorkspace(page)
  await page.getByRole("button", { name: /Add lead to/ }).first().click()
  const form = page.getByRole("dialog", { name: /Add item|Item details/ })
  await form.getByLabel("Company *").fill(input.company)
  await form.getByLabel("Role *").fill(input.role)
  await form.getByLabel("Priority").selectOption({ label: input.priority.toUpperCase() })
  await form.getByLabel("Work mode").selectOption({ label: input.workMode[0]!.toUpperCase() + input.workMode.slice(1) })
  await form.getByLabel("Fit score").fill(input.fit)
  await form.getByRole("button", { name: "Create item" }).click()
  await page.getByRole("button", { name: "Close detail" }).click()
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) test(`Given local runtime is still loading at ${viewport.width}px, when tincanban opens, then the startup cover stays visible until cards arrive`, async ({ page }) => {
  await page.setViewportSize(viewport)
  await page.addInitScript(() => {
    const instantiateStreaming = WebAssembly.instantiateStreaming.bind(WebAssembly)
    const released = new Promise<void>(resolve => {
      window.addEventListener("match:release-automerge", () => resolve(), { once: true })
    })
    WebAssembly.instantiateStreaming = async (source, imports) => {
      await released
      return instantiateStreaming(source, imports)
    }
  })
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const status = page.getByRole("status", { name: "Board status" })
  await expect(status).toBeVisible()
  await expect(status).toContainText("Starting local checks")
  await expect(page.locator(".topbar")).toBeHidden()
  await expect(page.locator(".topbar")).toHaveAttribute("inert", "")
  await expect(page.locator(".boot-placeholder")).toHaveCount(0)
  await expect(status).toHaveClass(/startup-screen/)
  expect((await status.boundingBox())!.height).toBeGreaterThan(64)
  await page.evaluate(() => window.dispatchEvent(new Event("match:release-automerge")))
  await expect(page.getByRole("region", { name: "Untitled" })).toBeVisible()
  await expect(status).toHaveCount(0)
})

test("Given an archived card, when Archive opens, then it expands into a filtered column and can collapse again", async ({ page }) => {
  await page.goto("/")
  await addLead(page, { company: "Cleo", role: "Ruby Engineer", priority: "p1", workMode: "remote", fit: "8" })
  await page.getByRole("button", { name: "Open Cleo — Ruby Engineer" }).click()
  await page.getByRole("button", { name: "Archive item", exact: true }).click()
  await page.getByRole("button", { name: "Close detail" }).click()

  await expect(page.getByRole("button", { name: "Open archive with 1 cards" })).toBeVisible()
  const archive = page.locator(".bin-column")
  const foldedWidth = await archive.evaluate(element => element.getBoundingClientRect().width)
  await page.getByRole("button", { name: "Open archive with 1 cards" }).click()
  await expect.poll(() => archive.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(foldedWidth + 100)
  await expect(page.locator(".bin-column")).toHaveClass(/bin-column-open/)
  await expect(page.locator(".bin-column").getByRole("button", { name: "Open Cleo — Ruby Engineer" })).toBeVisible()

  await page.getByRole("searchbox", { name: "Search cards", exact: true }).fill("missing")
  await expect(page.getByText("No matching cards", { exact: true })).toBeVisible()
  await expect(page.locator(".board > .column")).toHaveCount(0)
  await page.getByRole("button", { name: "Clear search and filters" }).click()
  await page.getByRole("button", { name: "Collapse archive" }).click()
  await expect(page.getByRole("button", { name: "Open archive with 1 cards" })).toBeVisible()
  await expect.poll(() => archive.evaluate(element => element.getBoundingClientRect().width)).toBeLessThan(foldedWidth + 24)

  await page.reload()
  await expect(page.getByRole("button", { name: "Open archive with 1 cards" })).toBeVisible()
  await expect.poll(() => archive.evaluate(element => element.getBoundingClientRect().width)).toBeLessThan(foldedWidth + 24)
  await page.getByRole("button", { name: "Open archive with 1 cards" }).click()
  await expect.poll(() => archive.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(foldedWidth + 100)
  await expect(archive.getByRole("button", { name: "Open Cleo — Ruby Engineer" })).toBeVisible()
  await page.getByRole("group", { name: "Filters" }).getByRole("combobox", { name: "Status", exact: true }).selectOption({ label: "Archive" })
  await expect(page.locator(".board > .column")).toHaveCount(1)
  await expect(page.locator(".bin-column")).toHaveClass(/bin-column-open/)
  await expect(page.locator(".bin-column").getByRole("button", { name: "Open Cleo — Ruby Engineer" })).toBeVisible()
  await expect(page.locator(".bin-column").getByText("Remote", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Clear search and filters" }).click()
  await expect(page.getByRole("button", { name: "Collapse Archive" })).toBeVisible()
  await page.getByRole("button", { name: "Collapse Archive" }).click()
  await expect(page.getByRole("button", { name: "Open archive with 1 cards" })).toBeVisible()
  await expect.poll(() => archive.evaluate(element => element.getBoundingClientRect().width)).toBeLessThan(foldedWidth + 24)
})

test("Given several leads, when filters intersect, then only matching cards remain and an empty result is explicit", async ({ page }) => {
  await page.goto("/")
  await addLead(page, { company: "Cleo", role: "Ruby", priority: "p0", workMode: "remote", fit: "9" })
  await addLead(page, { company: "VREY", role: "Product", priority: "p3", workMode: "hybrid", fit: "4" })

  const filters = page.getByRole("group", { name: "Filters" })
  await filters.getByLabel("Priority").selectOption({ label: "P1" })
  await expect(page.getByText("No matching cards", { exact: true })).toBeVisible()

  await filters.getByLabel("Priority").selectOption({ label: "P0" })
  await filters.getByLabel("Work mode").selectOption({ label: "Remote" })
  await filters.getByLabel("Fit score minimum").fill("8")
  await expect(page.getByRole("button", { name: "Open Cleo — Ruby" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Open VREY — Product" })).toHaveCount(0)
})

test("Given an iPhone 17e portrait viewport, when tincanban opens, then the status filter is immediately usable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")

  const filters = page.getByRole("group", { name: "Filters" })
  await expect(filters.getByRole("combobox", { name: "Status", exact: true })).toBeInViewport()

})

test("Given two tabs on one device, when one tab saves a card, then the other reads and merges IndexedDB without pairing", async ({ page }) => {
  const peer = await page.context().newPage()
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    await peer.goto("/")

    await addLead(page, { company: "Local-first", role: "Stored workspace", priority: "p1", workMode: "remote", fit: "8" })
    await expect(peer.getByRole("button", { name: "Open Local-first — Stored workspace" })).toBeVisible({ timeout: 5_000 })
  } finally {
    await peer.close()
  }
})

test("Given a fresh browser profile, when two tabs open the board together, then both retain one device key", async ({ page, context, browser, baseURL }) => {
  const second = await context.newPage()
  const separate = await browser.newContext({ baseURL })
  const device = (tab: import("@playwright/test").Page) => tab.evaluate(async () => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const { device: local } = await bootstrapIdentity()
    return { id: local.deviceId, publicKey: local.publicKey }
  })
  try {
    const anotherProfile = await separate.newPage()
    await Promise.all([page.goto("/"), second.goto("/")])
    const [first, other] = await Promise.all([device(page), device(second)])
    expect(first.id).toBeTruthy()
    expect(other).toEqual(first)
    await second.reload()
    expect(await device(second)).toEqual(first)
    await anotherProfile.goto("/")
    expect((await device(anotherProfile)).id).not.toBe(first.id)
  } finally {
    await separate.close()
  }
})

test("Given the board, when Sync is clicked, then members open before workspace selection without starting a node", async ({ page }) => {
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  expect(await page.evaluate(() => performance.getEntriesByType("resource").some((entry) => entry.name.includes("match_iroh")))).toBe(false)

  await page.getByRole("button", { name: "Sync", exact: true }).click()

  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("list", { name: "Mesh members" })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Transfer ownership" })).toHaveCount(0)
  await dialog.getByRole("button", { name: "Add someone" }).click()
  await expect(dialog.getByRole("button", { name: "Generate link", exact: true })).toBeVisible()
  await expect(dialog.getByLabel("Job search")).toBeChecked()
  await expect(dialog.getByRole("button", { name: "Add my device", exact: true })).toBeVisible()
  expect(await page.evaluate(() => performance.getEntriesByType("resource").some((entry) => entry.name.includes("match_iroh")))).toBe(false)
})

test("Given a private board, when the checkpoint worker fails and the owner retries, then the board stays responsive and earlier versions survive reload", async ({ page }) => {
  test.setTimeout(75_000)
  await page.addInitScript(() => {
    const historyJobs: string[] = []
    Object.defineProperty(window, "historyWorkerJobs", { value: historyJobs })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = message as { kind?: string }
      if (request?.kind === "checkpoint" || request?.kind === "archive") historyJobs.push(request.kind)
      Reflect.apply(post, this, [message, ...args])
    }
  })
  const historyJobs = () => page.evaluate(() => (window as Window & { historyWorkerJobs: string[] }).historyWorkerJobs)
  await page.goto("/")
  await addLead(page, { company: "Local archive", role: "Original position", priority: "p1", workMode: "remote", fit: "8" })
  await page.getByRole("button", { name: "Open Local archive — Original position", exact: true }).click()
  const detail = page.getByRole("dialog", { name: "Item overview" })
  await detail.getByRole("button", { name: "Edit", exact: true }).click()
  const edit = page.getByRole("dialog", { name: "Edit item" })
  await edit.getByLabel("Role *").fill("Current position")
  await edit.getByRole("button", { name: "Save changes", exact: true }).click()
  await detail.getByRole("button", { name: "Close detail", exact: true }).click()

  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const settings = await openSettingsFromSync(page, "Workspace")
  const maintenance = settings.getByRole("region", { name: "Workspace history" })
  const archive = maintenance.getByRole("button", { name: "Archive older history", exact: true })
  const workerScript = /\/peerHistoryArchiveWorker(?:\.ts(?:\?|$)|-[\w-]+\.js$)/
  let workerRequested = false
  const failWorker = Promise.withResolvers<void>()
  await page.route(workerScript, async route => {
    workerRequested = true
    await failWorker.promise
    await route.abort()
  }, { times: 1 })
  try {
    await archive.click()
    await expect.poll(() => workerRequested, { timeout: 10_000 }).toBe(true)
    expect(await historyJobs()).toEqual(["checkpoint"])
    await expect(maintenance.getByRole("button", { name: "Archiving history…" })).toBeDisabled()
    const workspaceTab = settings.getByRole("tab", { name: "Workspace", exact: true })
    await workspaceTab.click()
    await expect(workspaceTab).toBeFocused()
  } finally { failWorker.resolve() }
  await expect(maintenance.getByRole("alert")).toContainText("Could not archive history")
  await archive.click()
  const success = maintenance.getByRole("status").filter({ hasText: "Older history archived" })
  await expect(success.or(maintenance.getByRole("alert"))).toBeVisible({ timeout: 45_000 })
  await expect(success).toBeVisible()
  expect(await historyJobs()).toEqual(["checkpoint", "checkpoint", "archive"])

  await settings.getByRole("button", { name: "Dismiss", exact: true }).click()
  await page.getByRole("button", { name: "Open Local archive — Current position", exact: true }).click()
  await detail.getByRole("button", { name: "Edit", exact: true }).click()
  await edit.getByLabel("Role *").fill("Latest position")
  await edit.getByRole("button", { name: "Save changes", exact: true }).click()
  await detail.getByRole("button", { name: "Close detail", exact: true }).click()

  await openSettingsFromSync(page, "Workspace")
  await archive.click()
  await expect(success.or(maintenance.getByRole("alert"))).toBeVisible({ timeout: 45_000 })
  await expect(success).toBeVisible()

  await page.reload()
  await page.getByRole("button", { name: "Open Local archive — Latest position", exact: true }).click()
  await detail.getByRole("tab", { name: "History", exact: true }).click()
  const history = detail.getByRole("region", { name: "Item history", exact: true })
  const original = history.locator(".item-history-entry").filter({ hasText: "Create item" })
  for (let generation = 0; generation < 2 && !(await original.count()); generation++) {
    await history.getByRole("button", { name: "Load earlier history", exact: true }).click()
    await expect(history.getByRole("button", { name: "Reading earlier history…", exact: true })).toHaveCount(0, { timeout: 20_000 })
    await expect(history.getByRole("alert")).toHaveCount(0)
  }
  await original.getByRole("button", { name: "Restore this version", exact: true }).click()
  await expect(history.getByText("Version restored", { exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(detail.getByRole("heading", { name: "Local archive — Original position", exact: true })).toBeVisible()
})
