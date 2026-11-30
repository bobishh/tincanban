import { expect, test } from "./support/coverage"

for (const width of [320, 1280]) for (const startingBoard of ["only the starter", "an edited local board", "the starter with another local board"]) {
  const available = startingBoard !== "only the starter"
  test(`Given interrupted sign-in board loading at ${width}px and ${startingBoard}, when loading waits or fails, then ${available ? 'show saved boards immediately' : 'restore the board automatically'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.goto("/")
    await expect(page.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled()
    const starterBoardId = await page.evaluate(async startingBoard => {
      const app = (await import("/src/state.ts")).useTincanban()
      await app.whenReady()
      const starterWorkspaceId = app.activeWorkspace.id
      const starterBoardId = app.activeBoard.value!.id
      if (startingBoard === "the starter with another local board") await app.createWorkspaceAsync("Saved local board", "blank")
      if (startingBoard !== "only the starter") await app.createItemAsync({ title: "Retained card", parentId: app.genericColumns.value[0]!.id })
      if (startingBoard === "the starter with another local board") await app.switchWorkspace(starterWorkspaceId)
      const { beginIdentityBoardLoading, confirmIdentityCatalogInstalled } = await import("/src/app/identityBoardLoading.ts")
      const profile = app.getCurrentProfile()!
      const pending = await beginIdentityBoardLoading(profile)
      await confirmIdentityCatalogInstalled(profile, pending)
      return starterBoardId
    }, startingBoard)
    if (startingBoard === "the starter with another local board") await page.waitForURL(`**/boards/${starterBoardId}/untitled`)
    // Hold the real loader at its boundary; keep the application's persisted
    // resume, error, retry and board-selection paths intact.
    await page.route("**/src/app/loadIdentityBoards.ts", async route => {
      const response = await route.fetch()
      const source = await response.text()
      const marker = "let initialSelection = app.captureWorkspaceSelection();"
      expect(source).toContain(marker)
      const gate = `await new Promise((resolve, reject) => {
        window.__finishBoardLoading = (fail) => fail
          ? reject(new Error("Your boards are waiting for an available peer or stored copy."))
          : resolve();
      });`
      await route.fulfill({ response, body: source.replace(marker, `${gate}${marker}`) })
    })
    const finish = async (fail: boolean) => {
      await page.waitForFunction(() => typeof (window as unknown as { __finishBoardLoading?: unknown }).__finishBoardLoading === "function")
      await page.evaluate(fail => {
        const fixture = window as unknown as { __finishBoardLoading(fail: boolean): void }
        fixture.__finishBoardLoading(fail)
        delete (window as unknown as { __finishBoardLoading?: unknown }).__finishBoardLoading
      }, fail)
    }
    await page.reload()
    const cover = page.getByRole("region", { name: "Loading your boards", exact: true })
    if (available) {
      await expect(page.locator('.notice-overlay').filter({ hasText: /loading.*boards/i })).toHaveCount(0)
      await page.getByRole("button", { name: "Open workspaces", exact: true }).click()
    }
    const loadingNotice = page.locator(".identity-board-recovery")
    const retry = page.getByRole("button", { name: "Retry loading boards", exact: true })
    await expect(retry).toHaveCount(0)
    if (startingBoard === "the starter with another local board") {
      await page.getByRole("button", { name: /^Saved local board/ }).click()
      await expect(page.getByRole("button", { name: "Open Retained card", exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Open workspaces", exact: true }).click()
    }
    if (available) {
      await expect(cover).toHaveCount(0)
      await expect(loadingNotice).toHaveCount(0)
      await expect(page.locator("main.shell")).not.toHaveAttribute("inert")
      await expect(page.getByRole("button", { name: "Open Retained card", exact: true })).toBeVisible()
      await expect(page.locator("main.shell")).toHaveCSS("opacity", "1")
    } else {
      await expect(cover).toHaveAttribute("aria-busy", "true")
      await expect(page.locator("main.shell")).toHaveAttribute("inert", "")
      await expect(page.locator(".board").first()).toBeHidden()
      expect(await cover.boundingBox()).toEqual({ x: 0, y: 0, width, height: 844 })
    }
    await finish(true)
    if (available) {
      await expect(cover).toHaveCount(0)
      await expect(loadingNotice).toHaveCount(0)
      await expect(page.locator("main.shell")).not.toHaveAttribute("inert")
      await expect(page.getByRole("button", { name: "Open Retained card", exact: true })).toBeVisible()
    } else {
      await expect(cover).toHaveAttribute("aria-busy", "false")
      await expect(cover.getByRole("alert")).toContainText("available peer or stored copy")
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.waitForFunction(() => typeof (window as unknown as { __finishBoardLoading?: unknown }).__finishBoardLoading === "function")
    await expect(retry).toHaveCount(0)
    if (available) {
      await expect(cover).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Open Retained card", exact: true })).toBeVisible()
    } else {
      await expect(cover).toHaveAttribute("aria-busy", "true")
      await expect(page.locator("main.shell")).toHaveAttribute("inert", "")
    }
    await finish(false)
    await expect(cover).toHaveCount(0)
    await expect(page.locator("main.shell")).not.toHaveAttribute("inert")
    await expect(page.locator(".board").first()).toBeVisible()
    if (available) await expect(page.getByRole("button", { name: "Open Retained card", exact: true })).toBeVisible()
  })
}
