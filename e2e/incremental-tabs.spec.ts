import { expect, test } from "./support/coverage"
import { moveFirst, populatedBoard } from "./support/detailedBoard"

test("Two offline tabs converge on each card move and retain the final stage after reload", async ({ page, context }) => {
  test.setTimeout(120_000)
  await populatedBoard(page, true)
  const other = await context.newPage()
  await other.goto("/")
  await expect(other.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled({ timeout: 30_000 })
  const pages = [page, other]
  for (const tab of pages) {
    await expect(tab.getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible()
  }
  await context.setOffline(true)
  for (const [index, stage] of ["Applied", "Lead", "Applied", "Lead", "Applied", "Lead"].entries()) {
    await moveFirst(pages[index % 2]!, stage)
    for (const tab of pages) {
      await expect(tab.getByRole("region", { name: stage, exact: true })
        .getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(tab.getByRole("status").filter({ hasText: "Move failed" })).toHaveCount(0)
    }
  }
  await context.setOffline(false)
  await page.reload({ waitUntil: "commit" })
  await expect(page.getByRole("region", { name: "Lead", exact: true })
    .getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible()
  await other.close()
})
