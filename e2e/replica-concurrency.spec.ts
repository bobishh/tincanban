import { createHash } from "node:crypto"
import { approveRustyForFixture } from "./support/identityRustyFixture"
import { expect, test } from "./support/coverage"
import { startRustyService } from "./support/rustyService"

test("Given two tabs share an uncertain Rusty upload, when both retry the same board, then serialize complete passes and acknowledge the exact saved upload once", async ({ page, context, baseURL }) => {
  test.setTimeout(60_000)
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const other = await context.newPage()
  await other.goto("/")
  await expect(other.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const owner = await page.evaluate(async () => {
    const profile = (await import("/src/test/stateFixture.ts")).useTincanban().getCurrentProfile()!
    return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
  })
  const service = await startRustyService(owner, baseURL!)
  try {
    await approveRustyForFixture(page, service.origin)
    const scope = await page.evaluate(async origin => (await import("/e2e/support/replicaConcurrency.ts")).prepare(origin), service.origin)
    const uploads: Array<{ url: string; requestId: string; digest: string }> = []
    await context.route(`${service.origin}/v2/scopes/${scope}/objects/*`, async route => {
      const request = route.request()
      if (request.method() !== "PUT") return route.continue()
      const requestId = await request.headerValue("x-rusty-request-id")
      expect(requestId).toBeTruthy()
      uploads.push({ url: request.url(), requestId: requestId!,
        digest: createHash("sha256").update(request.postDataBuffer()!).digest("hex") })
      const first = uploads.length === 1
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      if (first) return route.abort()
      await route.fulfill({ response })
    })
    const sync = (tab: typeof page) => tab.evaluate(async id => (await import("/e2e/support/replicaConcurrency.ts")).sync(id), scope)
    await expect(sync(page)).rejects.toThrow()
    expect(uploads).toHaveLength(1)

    expect(await Promise.all([sync(page), sync(other)])).toEqual([true, true])
    expect(uploads).toHaveLength(2)
    expect(uploads[1]).toEqual(uploads[0])
    await expect(sync(page)).resolves.toBe(true)
    expect(uploads).toHaveLength(2)
  } finally {
    await other.close()
    await service.close()
  }
})
