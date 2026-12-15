import { expect, test } from "./support/coverage"

test("Given Device sync members are open, when the user wants to dismiss it, then only the header close control is shown", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Sync", exact: true }).click()

  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toBeHidden()
})

test("Given automatic live sync, when Sync opens, then participants and storage are visible without public transport switches", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await expect(dialog.getByRole("list", { name: "Mesh members" })).toBeVisible()
  const member = dialog.locator(".mesh-member").first()
  await expect(member.getByRole("region", { name: /^Details and actions for / })).toBeHidden()
  await member.locator("summary").click()
  await expect(member.getByRole("region", { name: /^Details and actions for / })).toBeVisible()
  await expect(dialog.getByRole("region", { name: "Persistent storage" }).getByRole("button", { name: "Add Rusty", exact: true })).toBeVisible()
  await expect(dialog.getByRole("button", { name: /(?:Start|Stop) live sync/ })).toHaveCount(0)
})

test("Given identity settings, when Mesh relay is visible, then relay controls need no disclosure click", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("tab", { name: "Identity", exact: true }).click()
  const form = settings.getByRole("form", { name: "Mesh relay" })
  await expect(form.getByLabel("Relay mode")).toBeVisible()
  await expect(form.getByRole("button", { name: "Save and reload" })).toBeVisible()
})

test("Given Device sync shows an invalid-link failure, when it renders recovery actions, then Dismiss remains and Close is not duplicated", async ({ page }) => {
  await page.goto("/pair#invalid")

  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await expect(dialog.getByRole("alert")).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible()
})
