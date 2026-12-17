import { createHash } from "node:crypto"
import { expect, test, type Page } from "./support/coverage"
import { addJobSearchLead, createJobSearchWorkspace } from "./support/workspaces"
import { approveRustyForFixture } from "./support/identityRustyFixture"
import { startRustyService } from "./support/rustyService"

function readEditorProjection(page: Page) {
  return page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { current, heads } = await defaultStorage.readAdmittedEditorState(useTincanban().activeWorkspace.id)
    return { current, heads }
  })
}

test("Given a board on Rusty, when unchanged polls repeat around an archived card and failed delivery, then only changed data is uploaded", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000)
  await page.goto("/")
  await createJobSearchWorkspace(page, "Rusty delivery")
  await addJobSearchLead(page, "Rusty retry card")
  const owner = await page.evaluate(async () => {
    const profile = (await import("/src/test/stateFixture.ts")).useTincanban().getCurrentProfile()!
    return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
  })
  const rusty = await startRustyService(owner, baseURL!)
  try {
    await approveRustyForFixture(page, rusty.origin)
    const scope = await page.evaluate(async origin => (await import("/e2e/support/replicaConcurrency.ts")).prepare(origin), rusty.origin)
    const uploads: Array<{ requestId: string; digest: string }> = []
    let fail = false
    await context.route(`${rusty.origin}/v2/scopes/${scope}/objects/*`, async route => {
      const request = route.request()
      if (request.method() !== "PUT") return route.continue()
      const requestId = await request.headerValue("x-rusty-request-id")
      expect(requestId).toBeTruthy()
      uploads.push({ requestId: requestId!, digest: createHash("sha256").update(request.postDataBuffer()!).digest("hex") })
      if (fail) return route.fulfill({ status: 503, body: "Delivery unavailable" })
      await route.continue()
    })

    const sync = () => page.evaluate(async id => (await import("/e2e/support/replicaConcurrency.ts")).sync(id), scope)
    const before = await readEditorProjection(page)
    expect(before.current).toBe(true)
    await expect(sync()).resolves.toBe(true)
    for (let index = 0; index < 4; index++) await expect(sync()).resolves.toBe(true)
    expect(uploads).toHaveLength(1)
    expect(await readEditorProjection(page)).toEqual(before)

    await page.getByRole("button", { name: "Open Rusty retry card — Engineer", exact: true }).click()
    await page.getByRole("dialog", { name: "Item overview" }).getByRole("button", { name: "Archive item", exact: true }).click()
    fail = true
    await expect(sync()).rejects.toThrow()
    fail = false
    await expect(sync()).resolves.toBe(true)
    await expect(sync()).resolves.toBe(true)
    expect(uploads).toHaveLength(3)
    expect(uploads[2]).toEqual(uploads[1])
    const archived = await readEditorProjection(page)
    expect(archived.current).toBe(true)
    expect(archived.heads).not.toEqual(before.heads)

    await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { defaultStorage } = await import("/src/storage.ts")
      await defaultStorage.withWorkspaceAuthorityMutation(useTincanban().activeWorkspace.id, transaction =>
        transaction.write(async () => {}))
    })
    expect(await readEditorProjection(page)).toEqual({ current: false, heads: undefined })
    await page.reload()
    await page.getByRole("region", { name: "Archive", exact: true })
      .getByRole("button", { name: "Open Archive with 1 cards", exact: true }).click()
    await expect(page.getByRole("button", { name: "Open Rusty retry card — Engineer", exact: true })).toBeVisible()
    expect(await readEditorProjection(page)).toEqual(archived)
  } finally { await rusty.close() }
})
