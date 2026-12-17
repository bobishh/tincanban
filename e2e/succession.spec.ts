import { expect, test, type Page } from "./support/coverage"
import { ensureJobSearchWorkspace } from "./support/workspaces"

async function inviteEditor(host: Page, guest: Page) {
  await host.getByRole("button", { name: "Sync", exact: true }).click()
  const hostDialog = host.getByRole("dialog", { name: "Device sync" })
  await hostDialog.getByRole("button", { name: "Add someone" }).click()
  await hostDialog.getByRole("button", { name: "Generate link" }).click()
  await guest.goto(await hostDialog.getByLabel("Pairing link").inputValue())
  const guestDialog = guest.getByRole("dialog", { name: "Device sync" })
  await guestDialog.getByRole("button", { name: "Accept and join" }).click()
  await hostDialog.getByLabel("Participant role").selectOption("editor")
  await hostDialog.getByRole("button", { name: "Approve access" }).click()
  await expect(guestDialog.getByText(/Connected to/)).toBeVisible({ timeout: 30_000 })
  await guestDialog.getByRole("button", { name: "Close", exact: true }).first().click()
  await hostDialog.getByRole("button", { name: "Close", exact: true }).first().click()
}

async function selectMember(dialog: ReturnType<Page["getByRole"]>, text: string) {
  const member = dialog.locator(".mesh-member").filter({ hasText: text }).first()
  await expect(member).toBeVisible({ timeout: 30_000 })
  const details = member.locator("details")
  if (await details.getAttribute("open") === null) await details.locator("summary").click()
}

test("Given an owner names an editor successor, when the editor claims succession, then every peer accepts the new owner", async ({ page, browser }) => {
  test.setTimeout(150_000)
  const context = await browser.newContext()
  const successor = await context.newPage()
  const ownerContext = page.context()
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    await successor.goto("/")
    await inviteEditor(page, successor)

    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerDialog = page.getByRole("dialog", { name: "Device sync" })
    await selectMember(ownerDialog, "editor")

    await ownerDialog.getByRole("button", { name: "Name successor" }).click()
    await expect(ownerDialog.getByText(/Named successor:/)).toBeVisible()

    await successor.getByRole("button", { name: "Sync", exact: true }).click()
    const successorDialog = successor.getByRole("dialog", { name: "Device sync" })
    await selectMember(successorDialog, "You")

    await expect(successorDialog.getByRole("button", { name: "Claim ownership" })).toBeVisible({ timeout: 30_000 })
    await page.close()
    await successorDialog.getByRole("button", { name: "Claim ownership" }).click()
    await expect(successor.getByLabel("Workspace role: owner")).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => successor.evaluate(async () => {
      const { useTincanban } = await import("/src/state.ts")
      const { readWorkspaceEngineCheckpoint } = await import("/src/storageJournal.ts")
      const { evaluateWorkspaceInWorker } = await import("/src/runtime/workspaceEngineWorkerClient.ts")
      const checkpoint = await readWorkspaceEngineCheckpoint(useTincanban().activeWorkspace.id)
      if (!checkpoint) return 0
      const result = JSON.parse(await evaluateWorkspaceInWorker(checkpoint.configuration, "null", checkpoint.bytes,
        JSON.stringify({ type: "inspectAuthority" }), Date.now()))
      return result.authority?.successionClaims?.length ?? 0
    })).toBe(1)
    const returningOwner = await ownerContext.newPage()
    await returningOwner.goto("/")
    await expect(returningOwner.getByLabel("Workspace role: editor")).toBeVisible({ timeout: 40_000 })
  } finally { await context.close() }
})

test("Given editor quorum recovery, when a majority votes, then one vote stays pending and quorum elects the candidate", async ({ page, browser }) => {
  test.setTimeout(180_000)
  const firstContext = await browser.newContext()
  const secondContext = await browser.newContext()
  const first = await firstContext.newPage()
  const second = await secondContext.newPage()
  const ownerContext = page.context()
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    await Promise.all([first.goto("/"), second.goto("/")])
    await inviteEditor(page, first)
    await inviteEditor(page, second)

    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerDialog = page.getByRole("dialog", { name: "Device sync" })

    await selectMember(ownerDialog, "You")
    await ownerDialog.getByRole("button", { name: "Enable editor quorum" }).click()
    await expect(ownerDialog.getByText("Editor quorum: 2 of 2.")).toBeVisible()

    await first.getByRole("button", { name: "Sync", exact: true }).click()
    const firstDialog = first.getByRole("dialog", { name: "Device sync" })
    await selectMember(firstDialog, "You")

    await expect(firstDialog.getByText("Editor quorum: 2 of 2.")).toBeVisible({ timeout: 30_000 })
    await second.getByRole("button", { name: "Sync", exact: true }).click()
    const secondDialog = second.getByRole("dialog", { name: "Device sync" })
    await selectMember(secondDialog, "You")

    await expect(secondDialog.getByText("Editor quorum: 2 of 2.")).toBeVisible({ timeout: 30_000 })
    for (const dialog of [firstDialog, secondDialog]) {

      const otherEditor = dialog.locator(".mesh-member").filter({ hasText: "editor", hasNotText: "You" }).first()
      await otherEditor.locator("summary").click()
      await expect(otherEditor.getByRole("list", { name: /^Connected browsers for / }).getByRole("listitem").first())
        .toBeVisible({ timeout: 30_000 })
    }
    await page.close()

    await selectMember(firstDialog, "You")

    await firstDialog.getByRole("button", { name: "Vote for yourself" }).click()
    await expect(firstDialog.getByRole("button", { name: "Claim ownership" })).toHaveCount(0)
    await expect(firstDialog.getByText(/^Vote recorded for /)).toBeVisible()
    await expect(firstDialog.getByRole("button", { name: /^Vote for / })).toHaveCount(0)

    const candidate = secondDialog.locator(".mesh-member").filter({ hasText: "editor", hasNotText: "You" }).first()
    await expect(candidate.locator("details")).toHaveAttribute("open", "")
    await candidate.getByRole("button", { name: /^Vote for / }).click()

    await expect(firstDialog.getByRole("button", { name: "Claim ownership" })).toBeVisible({ timeout: 30_000 })
    await firstDialog.getByRole("button", { name: "Claim ownership" }).click()
    await expect(first.getByLabel("Workspace role: owner")).toBeVisible({ timeout: 15_000 })
    const returningOwner = await ownerContext.newPage()
    await returningOwner.goto("/")
    await expect(returningOwner.getByLabel("Workspace role: editor")).toBeVisible({ timeout: 40_000 })
  } finally {
    await firstContext.close()
    await secondContext.close()
  }
})
