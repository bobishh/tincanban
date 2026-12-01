import { expect, test } from "./support/coverage"

test.use({ hasTouch: true })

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

test("Given a phone-sized card, when its stage changes, then the board and canvas reflect the new stage after reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const detail = await createBoard(page)
  const stages = detail.getByRole("group", { name: "Move card to column" })
  const doing = stages.getByRole("button", { name: "Doing", exact: true })
  await expect(stages.getByRole("button", { name: "To do", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(doing).toBeInViewport()
  await doing.tap()
  await expect(doing).toHaveAttribute("aria-pressed", "true")
  await expect(stages.getByRole("status")).toHaveCount(0)

  await detail.getByRole("button", { name: "Open full-screen canvas" }).click()
  await expect(doing).toHaveAttribute("aria-pressed", "true")
  const done = stages.getByRole("button", { name: "Done", exact: true })
  await done.tap()
  await expect(done).toHaveAttribute("aria-pressed", "true")
  await expect(stages.getByRole("status")).toHaveCount(0)
  await expect(detail.getByRole("region", { name: "Card canvas" })).toBeVisible()
  await detail.getByRole("button", { name: "Dismiss", exact: true }).click()
  await page.reload()
  await expect(page.getByRole("region", { name: "Done", exact: true }).getByRole("button", { name: "Open Read Dune" })).toBeVisible()
})

test("Given a failing stage write, when a move fails, then the original stage remains selected and another tap retries", async ({ page }) => {
  const detail = await createBoard(page)
  const stages = detail.getByRole("group", { name: "Move card to column" })
  await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { projectWorkspaceSettings } = await import("/src/domain/workspaceSettings.ts")
    const app = useTincanban()
    const settings = projectWorkspaceSettings(app.getActiveDoc()!)
    settings.board.cardStageButtons = [
      { columnId: settings.board.columns[2].id!, label: "Finished" },
      { columnId: settings.board.columns[1].id! },
    ]
    await app.executeCommandAsync({ kind: "updateWorkspaceSettings", settings })
  })
  await expect(stages.getByRole("button")).toHaveText(["Finished", "Doing", "To do"])
  const doing = stages.getByRole("button", { name: "Doing", exact: true })
  await page.evaluate(async () => (await import("/src/storage.ts")).setStorageFailureHookForTest(true))
  await doing.click()
  await expect(stages.getByRole("alert")).toContainText("Move failed")
  await expect(stages.getByRole("button", { name: "To do", exact: true })).toHaveAttribute("aria-pressed", "true")
  await page.evaluate(async () => (await import("/src/storage.ts")).setStorageFailureHookForTest(false))
  await doing.click()
  await expect(stages.getByRole("alert")).toHaveCount(0)
  await expect(stages.getByRole("status")).toHaveCount(0)
  await expect(doing).toHaveAttribute("aria-pressed", "true")
})
