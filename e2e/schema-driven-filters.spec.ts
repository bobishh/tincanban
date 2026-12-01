import { expect, test, type Page } from "./support/coverage"
import { addJobSearchLead, ensureJobSearchWorkspace } from "./support/workspaces"

async function openSettingsJson(page: Page) {
  await page.getByRole("button", { name: "Settings" }).click()
  const dialog = page.getByRole("dialog", { name: "Settings" })
  await dialog.getByRole("tab", { name: "Workspace", exact: true }).click()
  await dialog.getByText("settings.json", { exact: true }).click()
  return { dialog, editor: dialog.getByLabel("Workspace settings JSON") }
}

test.describe("Schema-driven board filters", () => {
  test("Given a job board with a custom filter, when the viewport narrows, then search and counts stay above a full-width filter grid", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    const { dialog, editor } = await openSettingsJson(page)
    const settings = JSON.parse(await editor.inputValue())
    settings.board.fields.push({
      title: "Условия работы",
      valueType: "select",
      required: false,
      options: [{ title: "Part time" }],
    })
    await editor.fill(JSON.stringify(settings, null, 2))
    await dialog.getByRole("button", { name: "Apply JSON" }).click()
    await addJobSearchLead(page, "Example Co")

    const toolbar = page.getByRole("region", { name: "tincanban controls" })
    const search = toolbar.getByRole("searchbox", { name: "Search cards" })
    const searchField = search.locator("..")
    const presence = toolbar.getByLabel("Workspace presence")
    const filters = toolbar.getByRole("group", { name: "Filters" })
    const status = filters.getByRole("combobox", { name: "Status", exact: true })
    const custom = filters.getByRole("combobox", { name: "Условия работы" })

    for (const width of [1440, 1240, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const searchBox = (await searchField.boundingBox())!
      const presenceBox = (await presence.boundingBox())!
      const filterBox = (await filters.boundingBox())!
      expect(filterBox.y).toBeGreaterThanOrEqual(searchBox.y + searchBox.height)
      expect(filterBox.y).toBeGreaterThanOrEqual(presenceBox.y + presenceBox.height)
      expect(filterBox.x).toBeCloseTo(searchBox.x, 0)
      expect(filterBox.x + filterBox.width).toBeLessThanOrEqual(width)
      await expect(custom).toBeInViewport()
      if (width > 560) {
        expect(presenceBox.x).toBeGreaterThan(searchBox.x + searchBox.width)
        expect(searchBox.width).toBeGreaterThan(width * 0.65)
        expect((await custom.boundingBox())!.y).toBeCloseTo((await status.boundingBox())!.y, 0)
      } else {
        expect(presenceBox.y).toBeGreaterThanOrEqual(searchBox.y + searchBox.height)
        expect(searchBox.width).toBeCloseTo(filterBox.width, 0)
      }
    }

    const filterLayout = async () => {
      const { x, y, width, height } = (await filters.boundingBox())!
      return { x, top: y - (await toolbar.boundingBox())!.y, width, height }
    }
    const before = await filterLayout()
    await search.fill("missing company")
    await expect(page.getByText("No matching cards", { exact: true })).toBeVisible()
    await expect(presence).toContainText("0 of 1 cards")
    expect(await filterLayout()).toEqual(before)
  })

  test("Given a renamed select option, when filters render, then they use the current schema title and stable option ID", async ({ page }) => {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    const { dialog, editor } = await openSettingsJson(page)
    const settings = JSON.parse(await editor.inputValue())
    const priority = settings.board.fields.find((field: any) => field.title === "Priority")
    const optionId = priority.options[0].id
    priority.options[0].title = "Now"
    await editor.fill(JSON.stringify(settings, null, 2))
    await dialog.getByRole("button", { name: "Apply JSON" }).click()

    const priorityFilter = page.getByRole("group", { name: "Filters" }).getByLabel("Priority")
    await expect(priorityFilter.getByRole("option", { name: "Now" })).toHaveAttribute("value", optionId)
    await expect(priorityFilter.getByRole("option", { name: /P0 · now/ })).toHaveCount(0)
  })

  test("Given a generic workspace select field, when one option is filtered, then only matching items remain", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("button", { name: "Open workspaces" }).click()
    await page.getByRole("button", { name: "New workspace" }).click()
    const create = page.getByRole("dialog", { name: "Create workspace" })
    await create.getByLabel("Title").fill("Reading filters")

    await create.getByRole("button", { name: "Create" }).click()

    const { dialog, editor } = await openSettingsJson(page)
    const settings = JSON.parse(await editor.inputValue())
    settings.board.fields.push({
      title: "Genre",
      valueType: "select",
      required: false,
      options: [{ title: "Sci-fi" }, { title: "Essay" }],
    })
    await editor.fill(JSON.stringify(settings, null, 2))
    await dialog.getByRole("button", { name: "Apply JSON" }).click()

    for (const [title, genre] of [["Dune", "Sci-fi"], ["Ways of Seeing", "Essay"]]) {
      await page.getByRole("region", { name: "To do" }).getByRole("button", { name: "Add item to To do" }).click()
      const form = page.getByRole("dialog", { name: "Item details" })
      await form.getByLabel("Title *").fill(title)
      await form.getByLabel("Genre").selectOption({ label: genre })
      await form.getByRole("button", { name: "Save item" }).click()
    }

    await page.getByRole("group", { name: "Filters" }).getByLabel("Genre").selectOption({ label: "Sci-fi" })
    await expect(page.getByText("Dune")).toBeVisible()
    await expect(page.getByText("Ways of Seeing")).toHaveCount(0)
  })

  test("Given a numeric schema field, when filters render, then bounds come from the schema without preset buckets", async ({ page }) => {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    const filters = page.getByRole("group", { name: "Filters" })
    await expect(filters.getByLabel("Fit score minimum")).toHaveAttribute("min", "0")
    await expect(filters.getByLabel("Fit score maximum")).toHaveAttribute("max", "10")
    await expect(filters.getByRole("option", { name: "8–10" })).toHaveCount(0)
  })
})
