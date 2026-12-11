import { expect, test } from "./support/coverage"
import { launchRelayPhone } from "./support/irohRelay"

test("Given an enrolled mobile owner device with large history, when desktop photo changes while mobile is closed, then cold reopening receives the photo without another upload", async ({ page, playwright }, info) => {
  test.setTimeout(120_000)
  // WebKitGTK cannot establish this WebRTC path. Linux CI checks delivery in
  // mobile Chromium; separate WebKit tests cover crop and tab presentation.
  // macOS retains the real cross-engine WebKit enrollment and cold-start check.
  const { browser: mobileBrowser, context, name } = await launchRelayPhone(playwright)
  const phone = await context.newPage()
  info.annotations.push({ type: "mobile-browser", description: name })
  try {
    await Promise.all([page, phone].map(device =>
      device.route("**/v1/{logs,traces}", route => route.fulfill({ json: {} }))))
    await page.goto("/")
    await page.getByRole("button", { name: "Open workspaces" }).click()
    await page.getByRole("button", { name: "New workspace" }).click()
    const workspace = page.getByRole("dialog", { name: "Create workspace" })
    await workspace.getByLabel("Title", { exact: true }).fill("Mobile profile board")
    await workspace.getByRole("button", { name: "Create", exact: true }).click()
    await page.getByRole("button", { name: "Add item to To do", exact: true }).click()
    const item = page.getByRole("dialog", { name: "Item details" })
    await item.getByLabel("Title *", { exact: true }).fill("Mobile profile history")
    await item.getByPlaceholder("Description or notes...").evaluate(element => {
      const body = element as HTMLTextAreaElement
      body.value = "Description line.\n".repeat(18400)
      body.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await item.getByRole("button", { name: "Save item", exact: true }).click()
    await expect(item).toBeHidden({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Open Mobile profile history", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const host = page.getByRole("dialog", { name: "Device sync" })
    await host.getByRole("button", { name: "Add someone", exact: true }).click()
    await host.getByRole("button", { name: "Add my device", exact: true }).click()
    await phone.goto(await host.getByLabel("Pairing link").inputValue())
    const join = phone.getByRole("dialog", { name: "Device sync" })
    const replace = join.getByRole("checkbox", { name: /Replace this device.s identity/ })
    await join.getByRole("button", { name: "Add this device", exact: true }).waitFor({ state: "visible" })
    if (await replace.count()) await replace.check()
    await join.getByRole("button", { name: "Add this device", exact: true }).click()
    await expect(join.getByText("Waiting for approval", { exact: true })).toBeVisible()
    await host.getByRole("button", { name: "Approve device", exact: true }).click()
    const enrolled = join.getByText("Device enrolled", { exact: true })
    await expect(enrolled.or(join.getByRole("alert"))).toBeVisible({ timeout: 30_000 })
    await expect(enrolled).toBeVisible()
    await join.getByRole("button", { name: "Close", exact: true }).click()
    await host.getByRole("button", { name: "Close", exact: true }).click()
    // Close a device that has finished enrollment and exchanged durable peer routes.
    await Promise.all([page, phone].map(device =>
      expect(device.getByRole("img", { name: "Mesh connected", exact: true })).toBeVisible({ timeout: 45_000 })))
    await phone.goto("about:blank")
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    const data = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = 128; canvas.height = 128
      const paint = canvas.getContext("2d")!
      paint.fillStyle = "#2563eb"; paint.fillRect(0, 0, 128, 128)
      return canvas.toDataURL("image/png").split(",")[1]!
    })
    await page.getByLabel("Choose photo").setInputFiles({ name: "portrait.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") })
    await page.getByRole("dialog", { name: "Crop profile photo" }).getByRole("button", { name: "Use photo", exact: true }).click()
    await page.getByRole("button", { name: "Save profile", exact: true }).click()
    await expect(page.getByRole("status").filter({ hasText: "Profile saved." })).toBeVisible()
    const photo = page.getByRole("img", { name: "Your profile photo" })
    await expect(photo).toBeVisible()
    const source = await photo.getAttribute("src")
    await phone.goto(new URL("/", page.url()).href)
    await expect(phone.getByLabel("Workspace role: owner")).toBeVisible({ timeout: 30_000 })
    await expect(phone.getByRole("region", { name: "Mobile profile board", exact: true })
      .getByRole("button", { name: "Open Mobile profile history", exact: true })).toBeVisible()
    await phone.getByRole("button", { name: "Menu", exact: true }).click()
    await phone.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(phone.getByRole("tab")).toHaveCount(0)
    await expect(phone.getByRole("list", { name: "Mesh members" })).toBeVisible()
    await expect(phone.getByRole("region", { name: "Rusty", exact: true })).toBeVisible()
    await expect(phone.locator(".mesh-member .participant-avatar-photo")).toHaveAttribute("src", source!, { timeout: 30_000 })
    await phone.screenshot({ path: info.outputPath("mobile-profile-arrived.png") })
  } finally { await context.close(); await mobileBrowser.close() }
})
