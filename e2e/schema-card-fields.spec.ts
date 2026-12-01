import { expect, test } from "./support/coverage"

for (const width of [1440, 390]) {
  test(`Given a configured board at ${width}px, when literal and structured fields are edited, then short values and long sections stay readable`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto("/")
    await page.getByRole("button", { name: "Open workspaces" }).click()
    await page.getByRole("button", { name: "New workspace" }).click()
    const creation = page.getByRole("dialog", { name: "Create workspace" })
    await creation.getByLabel("Title", { exact: true }).fill("Configured fields")
    await creation.getByRole("button", { name: "Create", exact: true }).click()
    await expect(creation).toBeHidden()
    await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { projectWorkspaceSettings } = await import("/src/domain/workspaceSettings.ts")
      const app = useTincanban()
      const settings = projectWorkspaceSettings(app.getActiveDoc()!)
      settings.board.fields = [
        { title: "Source text", valueType: "text", required: false },
        { title: "Payload", valueType: "text", required: false, format: "json" },
        { title: "Snippet", valueType: "text", required: false, format: "code" },
        { title: "Summary", valueType: "text", required: false },
      ]
      await app.executeCommandAsync({ kind: "updateWorkspaceSettings", settings })
    })
    await page.getByRole("button", { name: /Add item to/ }).first().click()
    const form = page.getByRole("dialog", { name: "Item details", exact: true })
    await form.getByLabel("Title *").fill("Release checklist")
    await form.getByLabel("Source text", { exact: true }).fill('{"decision": not JSON, just text')
    await form.getByLabel("Payload", { exact: true }).fill("{broken")
    await form.getByLabel("Snippet", { exact: true }).fill('<script>window.unwanted = true</script>')
    await form.getByLabel("Summary", { exact: true }).fill("3 gates left")
    await form.getByRole("button", { name: "Save item", exact: true }).click()
    await expect(form.getByRole("alert")).toContainText("Payload must be valid JSON")
    await expect(form.getByLabel("Source text", { exact: true })).toHaveValue('{"decision": not JSON, just text')
    await form.getByLabel("Payload", { exact: true }).fill('{"release":"2026.10","approved":false}')
    await form.getByRole("button", { name: "Save item", exact: true }).click()
    await page.getByRole("button", { name: "Open Release checklist", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview", exact: true })
    await expect(detail).toContainText('{"decision": not JSON, just text')
    await expect(detail.getByText("Source snapshot", { exact: true })).toHaveCount(0)
    await expect(detail.getByRole("heading", { name: "Payload", exact: true })).toHaveCount(0)
    await detail.getByRole("tab", { name: "Materials", exact: true }).click()
    const payload = detail.locator("pre").filter({ hasText: '"approved":false' })
    await expect(detail.getByRole("heading", { name: "Payload", exact: true })).toBeVisible()
    await expect(payload).toBeVisible()
    expect(await page.evaluate(() => (window as Window & { unwanted?: boolean }).unwanted)).toBeUndefined()
    await detail.getByRole("button", { name: "Edit", exact: true }).click()
    const edit = page.getByRole("dialog", { name: "Edit item", exact: true })
    await edit.getByLabel("Source text", { exact: true }).fill("Release readiness notes: compatibility, staged rollout, support coverage, rollback ownership, and final approval. ".repeat(3))
    await edit.getByLabel("Snippet", { exact: true }).fill('const rollbackPlan = "ready";')
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await expect(edit).toBeHidden()
    await page.reload()
    await page.getByRole("button", { name: "Open Release checklist", exact: true }).click()
    const restoredDetail = page.getByRole("dialog", { name: "Item overview", exact: true })
    const materials = restoredDetail.getByRole("tab", { name: "Materials", exact: true })
    await expect(restoredDetail.getByText("3 gates left", { exact: true })).toBeVisible()
    await expect(restoredDetail.getByRole("heading", { name: "Source text", exact: true })).toHaveCount(0)
    await materials.click()
    await restoredDetail.getByLabel("Find material").selectOption({ label: "Source text" })
    const source = restoredDetail.getByText(/^Release readiness notes/)
    await expect(restoredDetail.getByRole("heading", { name: "Source text", exact: true })).toBeVisible()
    await expect(source).toBeVisible()
    const fields = restoredDetail.locator(".configured-card-field")
    await expect(fields).toHaveCount(3)
    const rendered = await fields.evaluateAll(elements => elements.map(element => ({ title: element.querySelector("dt")?.textContent, wide: element.classList.contains("configured-card-field-wide") })))
    const schemaOrder = await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { projectBoardSchema } = await import("/src/domain/schema.ts")
      const app = useTincanban()
      return projectBoardSchema(app.getActiveDoc()!, app.activeBoard.value!.id).fields.map(field => field.title)
    })
    expect(rendered.map(field => field.title)).toEqual(schemaOrder.filter(title => title !== "Summary"))
    expect(Object.fromEntries(rendered.map(field => [field.title, field.wide]))).toEqual({ "Source text": true, Payload: true, Snippet: true })
    await restoredDetail.getByRole("button", { name: "Open full-screen canvas", exact: true }).click()
    const canvas = restoredDetail.getByRole("region", { name: "Card canvas" })
    await restoredDetail.getByLabel("Find a block").selectOption({ label: "Source text" })
    await canvas.getByRole("button", { name: "Open Source text", exact: true }).click()
    await expect(canvas.getByText(/^Release readiness notes/)).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    if (width === 1440) await page.screenshot({ path: testInfo.outputPath("release-checklist-detail.png") })
  })
}

for (const width of [1440, 390]) {
  test(`Given a mixed dynamic schema at ${width}px, when opening a release checklist, then every value type keeps rank order and long content wraps`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 })
    await page.goto("/")
    await page.getByRole("button", { name: "Open workspaces" }).click()
    await page.getByRole("button", { name: "New workspace" }).click()
    const creation = page.getByRole("dialog", { name: "Create workspace" })
    await creation.getByLabel("Title", { exact: true }).fill("Release checklist")
    await creation.getByRole("button", { name: "Create", exact: true }).click()
    await expect(creation).toBeHidden()

    const longUrl = `https://example.test/releases/2026.10/${"rollout-".repeat(18)}`
    const releaseNotes = `### Rollout plan\n\nShip to **production** after the [smoke run](https://example.test/smoke). ${"Confirm rollback owner, support coverage, and dashboard readiness. ".repeat(3)}`
    await page.evaluate(async ({ longUrl, releaseNotes }) => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { projectWorkspaceSettings } = await import("/src/domain/workspaceSettings.ts")
      const { projectBoardSchema } = await import("/src/domain/schema.ts")
      const app = useTincanban()
      const doc = app.getActiveDoc()!
      const settings = projectWorkspaceSettings(doc)
      settings.board.fields = [
        { title: "Owner", valueType: "text", required: false },
        { title: "Payload", valueType: "text", required: false, format: "json" },
        { title: "Snippet", valueType: "text", required: false, format: "code" },
        { title: "Release notes", valueType: "text", required: false, format: "markdown" },
        { title: "Ticket count", valueType: "number", required: false, min: 0 },
        { title: "Published", valueType: "boolean", required: false },
        { title: "Target", valueType: "select", required: false, options: [{ title: "Staging" }, { title: "Production" }] },
        { title: "Source URL", valueType: "url", required: false },
        { title: "Deadline", valueType: "date", required: false },
        { title: "Kickoff", valueType: "datetime", required: false },
        { title: "Unassigned", valueType: "text", required: false },
      ]
      await app.executeCommandAsync({ kind: "updateWorkspaceSettings", settings })
      const board = Object.values(app.getActiveDoc()!.entities).find((entity: any) => entity.kind === "board")!
      const schema = projectBoardSchema(app.getActiveDoc()!, board.id)
      const field = (title: string) => schema.fields.find(entry => entry.title === title)!
      const values = {
        [field("Owner").id!]: "Mara",
        [field("Payload").id!]: '{"release":"2026.10","approved":false}',
        [field("Snippet").id!]: 'const rollbackPlan = "ready";',
        [field("Release notes").id!]: releaseNotes,
        [field("Ticket count").id!]: 0,
        [field("Published").id!]: false,
        [field("Target").id!]: field("Target").options![1].id!,
        [field("Source URL").id!]: longUrl,
        [field("Deadline").id!]: "2026-10-20",
        [field("Kickoff").id!]: "2026-10-20T09:30",
      }
      await app.executeCommandAsync({ kind: "createItem", parentId: schema.columns[0].id!, title: "Release checklist", body: "", values })
    }, { longUrl, releaseNotes })

    await page.getByRole("button", { name: "Open Release checklist", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview", exact: true })
    const grid = detail.locator(".passport-fields")
    const fields = detail.locator(".configured-card-field")
    const readFields = () => fields.evaluateAll(elements => elements.map(element => ({
      id: element.getAttribute("data-field-id"),
      title: element.querySelector("dt")?.textContent,
      wide: element.classList.contains("configured-card-field-wide"),
    })))
    await expect(fields).toHaveCount(7)
    const overviewFields = await readFields()
    const schemaOrder = await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { projectBoardSchema } = await import("/src/domain/schema.ts")
      const app = useTincanban()
      const board = Object.values(app.getActiveDoc()!.entities).find((entity: any) => entity.kind === "board")!
      return projectBoardSchema(app.getActiveDoc()!, board.id).fields
        .filter(field => field.title !== "Unassigned").map(field => ({ id: field.id, title: field.title }))
    })
    const longFields = new Set(["Payload", "Snippet", "Release notes"])
    expect(overviewFields.map(({ id, title }) => ({ id, title }))).toEqual(schemaOrder.filter(field => !longFields.has(field.title)))
    expect(Object.fromEntries(overviewFields.map(field => [field.title, field.wide]))).toEqual({
      Owner: false, "Ticket count": false, Published: false, Target: false, "Source URL": true, Deadline: false, Kickoff: false,
    })
    await expect(grid.locator('[data-field-id]').filter({ has: page.getByText("Published", { exact: true }) })).toContainText("No")
    await expect(grid.locator('[data-field-id]').filter({ has: page.getByText("Ticket count", { exact: true }) })).toContainText("0")
    await expect(grid.getByText("Unassigned", { exact: true })).toHaveCount(0)
    await expect(grid.getByText("Mara", { exact: true })).toBeVisible()
    await expect(grid.getByText("Production", { exact: true })).toBeVisible()
    const link = grid.locator('[data-field-id]').filter({ has: page.getByText("Source URL", { exact: true }) }).locator("a")
    await expect(link).toHaveAttribute("href", longUrl)
    expect(await grid.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await expect(detail.getByRole("heading", { name: "Release notes", exact: true })).toHaveCount(0)
    await detail.getByRole("tab", { name: "Materials", exact: true }).click()
    await expect(fields).toHaveCount(3)
    const materialsFields = await readFields()
    expect(materialsFields.map(({ id, title }) => ({ id, title }))).toEqual(schemaOrder.filter(field => longFields.has(field.title)))
    expect(materialsFields.every(field => field.wide)).toBe(true)
    await expect(detail.getByRole("heading", { name: "Release notes", exact: true })).toBeVisible()
    await expect(detail.getByRole("link", { name: "smoke run", exact: true })).toHaveAttribute("href", "https://example.test/smoke")
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    if (width === 1440) {
      await page.getByRole("button", { name: "Dismiss notice" }).click()
      await page.waitForTimeout(400)
      await page.screenshot({ path: testInfo.outputPath("release-checklist-mixed-schema.png") })
    }
  })
}
