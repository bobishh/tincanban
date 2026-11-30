import { expect, test } from "./support/coverage"

async function createBoard(page: import("@playwright/test").Page) {
  await page.goto("/")
  await page.getByRole("button", { name: "Open workspaces" }).click()
  await page.getByRole("button", { name: "New workspace" }).click()
  const dialog = page.getByRole("dialog", { name: "Create workspace" })
  await dialog.getByLabel("Title").fill("Reading List")

  await dialog.getByRole("button", { name: "Create" }).click()
  await page.getByRole("button", { name: "Add item to To do" }).click()
  const form = page.getByRole("dialog", { name: "Item details" })
  await form.getByLabel("Title *").fill("Read Dune")
  await form.getByRole("button", { name: "Save item" }).click()
  await page.getByRole("button", { name: "Open Read Dune" }).click()
  return page.getByRole("dialog", { name: "Item overview" })
}

test("Given a card in a column, when its status is edited, then the board shows the new column without duplicate status controls in the card", async ({ page }) => {
  const detail = await createBoard(page)
  await expect(detail.getByRole("group", { name: "Move card to column" })).toHaveCount(0)
  await detail.getByRole("button", { name: "Open full-screen canvas" }).click()
  await expect(detail.getByRole("heading", { name: "Stage", exact: true })).toHaveCount(0)

  await detail.getByRole("button", { name: "Edit", exact: true }).click()
  const editor = page.getByRole("dialog", { name: "Edit item", exact: true })
  await editor.getByRole("combobox", { name: "Status *", exact: true }).selectOption({ label: "Doing" })
  await editor.getByRole("button", { name: "Save changes" }).click()
  await expect(editor).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole("region", { name: "Doing", exact: true }).getByRole("button", { name: "Open Read Dune" })).toBeVisible()
})
