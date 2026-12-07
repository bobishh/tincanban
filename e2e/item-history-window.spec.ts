import { expect, test } from "./support/coverage"
import { createJobSearchWorkspace } from "./support/workspaces"

const intakeHash = "561c9b1cbaa3e9518d18b6e0555c1f8d4d11d3a9f4198978842489ec0da45958"

test("Given a saved card, when its history worker fails, then overview remains available and history can be retried", async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    let failed = false
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if (!failed && (message as { request?: { kind?: string } })?.request?.kind === "item-history") {
        failed = true
        throw new Error("Cannot send item history job")
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await page.goto("/")
  await createJobSearchWorkspace(page, "History worker")
  await page.getByRole("button", { name: "Add lead to Lead", exact: true }).click()
  const form = page.getByRole("dialog", { name: "Add item", exact: true })
  await form.getByLabel("Company *").fill("History Corp")
  await form.getByLabel("Role *").fill("Engineer")
  await form.getByRole("button", { name: "Create item", exact: true }).click()
  const detail = page.getByRole("dialog", { name: "Item overview", exact: true })
  await detail.getByRole("tab", { name: "History", exact: true }).click()
  const history = detail.getByRole("region", { name: "Item history", exact: true })
  await expect(history.getByRole("alert")).toHaveText("Could not read current history")
  await detail.getByRole("tab", { name: "Overview", exact: true }).click()
  await expect(history).toHaveCount(0)
  await detail.getByRole("tab", { name: "History", exact: true }).click()
  await expect(history.getByRole("button", { name: "Inspect change", exact: true })).toBeVisible()
})

for (const width of [390, 1440]) {
  test(`Given a lead at ${width}px, when inspecting history and copying hashes, then a separate history tab preserves full values after clipboard failure`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 })
    await page.goto("/")
    await createJobSearchWorkspace(page, "History windows")
    await page.getByRole("button", { name: "Add lead to Lead", exact: true }).click()
    const form = page.getByRole("dialog", { name: "Add item", exact: true })
    await form.getByLabel("Company *").fill("History Corp")
    await form.getByLabel("Role *").fill("Engineer")
    await form.getByLabel("Description", { exact: true }).fill(`Intake: ${intakeHash}`)
    await form.getByRole("button", { name: "Create item", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview", exact: true })
    await expect(detail.locator(".item-history-entry")).toHaveCount(0)

    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (value: string) => { sessionStorage.setItem("copied-code", value) },
      } })
    })
    const intake = detail.getByRole("group", { name: "Hash", exact: true })
    await expect(intake.locator("code")).toHaveText(intakeHash)
    await intake.getByRole("button", { name: "Copy Hash", exact: true }).click()
    expect(await page.evaluate(() => sessionStorage.getItem("copied-code"))).toBe(intakeHash)

    await detail.getByRole("tab", { name: "History", exact: true }).click()
    await expect(detail.getByRole("tab", { name: "History", exact: true })).toHaveAttribute("aria-selected", "true")
    const history = detail.getByRole("region", { name: "Item history", exact: true })
    const entry = history.locator(".item-history-entry").first()
    await expect(entry.getByText("Change hash", { exact: true })).toHaveCount(0)
    await entry.getByRole("button", { name: "Inspect change", exact: true }).click()
    const hash = history.getByRole("group", { name: "Change hash", exact: true })
    await expect(hash).toBeVisible()
    const fullHash = await hash.locator("code").innerText()
    expect(fullHash).toMatch(/^[a-f0-9]{64}$/)
    await hash.getByRole("button", { name: "Copy Change hash", exact: true }).click()
    expect(await page.evaluate(() => sessionStorage.getItem("copied-code"))).toBe(fullHash)
    await expect(hash.getByRole("status")).toHaveText("Copied")

    await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw new Error("Clipboard denied") },
    } }) })
    await hash.getByRole("button", { name: "Copy Change hash", exact: true }).click()
    await expect(hash.getByRole("status")).toContainText("Select the code")
    await expect(hash.locator("code")).toHaveText(fullHash)
    expect(await hash.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    expect(await history.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)

    await history.getByRole("button", { name: "Back to history", exact: true }).click()
    await history.getByRole("button", { name: "Load earlier history", exact: true }).scrollIntoViewIfNeeded()
    const load = await history.getByRole("button", { name: "Load earlier history", exact: true }).boundingBox()
    const last = await history.locator(".item-history-entry").last().boundingBox()
    expect(load!.y).toBeGreaterThanOrEqual(last!.y + last!.height)
    await detail.locator(".scroll-frame-viewport").evaluate(element => { element.scrollTop = 0 })
    await page.screenshot({ path: testInfo.outputPath("history.png"), animations: "disabled" })
    await detail.getByRole("tab", { name: "Overview", exact: true }).click()
    await expect(history).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath("detail.png"), animations: "disabled" })
  })
}
