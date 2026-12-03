import { expect, test } from "./support/coverage"
import { createJobSearchWorkspace } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"

const identityOrigin = process.env.IDENTITY_E2E_ORIGIN
if (!identityOrigin) throw new Error("Run Identity acceptance with an isolated provider and IDENTITY_E2E_ORIGIN")

test("Given a signed-in board owner, add Rusty to the board and reuse its person policy to connect Identity", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000)
  const portal = await context.newPage()
  await portal.goto(identityOrigin!)
  await portal.getByRole("button", { name: "Create identity", exact: true }).click()
  await portal.locator('#create-form input[name="displayName"]').fill("Storage Owner")
  await portal.locator("#create-form").getByRole("button", { name: "Create identity", exact: true }).click()
  await portal.getByRole("heading", { name: "Save your recovery" }).waitFor()
  const download = portal.waitForEvent("download")
  await portal.getByRole("button", { name: "Download encrypted identity file", exact: true }).click()
  await download
  await portal.locator('input[name="saved-words"]').check()
  await portal.getByRole("button", { name: "Continue to identity", exact: true }).click()

  await page.goto("/")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await page.getByRole("heading", { name: "Authorize app device" }).waitFor()
  await page.getByRole("button", { name: "Approve app device", exact: true }).click()
  await page.waitForURL(url => url.origin === new URL(baseURL!).origin)
  const replacement = page.getByRole("dialog", { name: "Identity profile", exact: true })
  await expect(replacement).toBeHidden({ timeout: 30_000 })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("tab", { name: "Identity", exact: true }).click()
  await expect(page.getByRole("region", { name: "Your profile", exact: true })).toContainText("Storage Owner")
  await page.getByRole("button", { name: "Dismiss", exact: true }).click()
  await createJobSearchWorkspace(page, "Connected board")
  const boardUrl = page.url()
  const rusty = await startRustyService({}, `${baseURL},${identityOrigin}`)
  try {
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const storage = page.getByRole("region", { name: "Rusty", exact: true })
    await storage.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await storage.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await page.getByRole("heading", { name: "Authorize app device" }).waitFor()
    await page.getByRole("button", { name: "Approve device and link services", exact: true }).click()
    await expect(page).toHaveURL(boardUrl, { timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(storage.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })

    // Reproduce the pending request left by the old portal after its 403.
    const staleCreateStatus = await portal.evaluate(async origin => {
      const { BrowserIdentityStore, signEnvelope } = await import("/vendor/meta-mesh/packages/mesh-identity/src/index.ts")
      const { discoverRustyService } = await import("/vendor/meta-mesh/packages/mesh-replication/src/rustyManagement.ts")
      const { createRustyManagementMutationClient, RustyManagementMutationHttpError } =
        await import("/vendor/meta-mesh/packages/mesh-replication/src/rustyManagementMutation.ts")
      const { IdentityRustyJournal } = await import("/src/identityRustyJournal.ts")
      const profile = await new BrowserIdentityStore({ storageKey: "meta-mesh.identity.profile.v1" }).bootstrap()
      const { deviceId, publicKey: devicePublicKey } = profile.device
      const { personId } = profile.identity
      const { servicePublicKey } = await discoverRustyService(origin)
      const journal = new IdentityRustyJournal(personId, deviceId)
      const client = createRustyManagementMutationClient({
        binding: { origin, servicePublicKey, resourceKind: "person", resourceId: personId },
        identity: profile.identity, deviceId, devicePublicKey, certificates: [profile.certificate],
        ensureCurrent: () => {}, ensureAuthorityCurrent: () => {},
        getCapability: async () => undefined, getParentCapability: async () => undefined,
        signAuthorization: payload => signEnvelope(profile.privateKeys.devicePrivateKey, payload, deviceId),
        journal: {
          read: binding => journal.readManagement(binding),
          prepare: (binding, request, guard) => journal.prepareManagement(binding, request, guard),
          complete: (binding, request, capability, guard) => journal.completeManagement(binding, request, capability, guard),
        },
      })
      try {
        await client.update({ operations: ["management.update", "resource.create"], revokedDeviceIds: [] })
      } catch (error) {
        if (error instanceof RustyManagementMutationHttpError) return error.status
        throw error
      }
    }, rusty.origin)
    expect(staleCreateStatus).toBe(403)

    await portal.reload()
    await portal.getByRole("tab", { name: "Storage", exact: true }).click()
    const identityStorage = portal.getByRole("tabpanel", { name: "Storage" })
    await expect(identityStorage.getByRole("checkbox")).toHaveCount(0)
    await identityStorage.getByLabel("Rusty service origin", { exact: true }).fill(rusty.origin)
    const personWrites: string[] = []
    portal.on("request", request => {
      if (request.method() === "PUT" && request.url().startsWith(`${rusty.origin}/v2/management/person/`)) {
        personWrites.push(request.url())
      }
    })
    const personStatus = `${rusty.origin}/v2/management/person/*/status`
    await portal.route(personStatus, route => route.fulfill({
      status: 503,
      headers: { "access-control-allow-origin": identityOrigin! },
    }), { times: 1 })
    await identityStorage.getByRole("button", { name: "Connect to Rusty", exact: true }).click()
    await expect(identityStorage.getByRole("alert")).toBeVisible()
    await expect(identityStorage).toContainText("No Rusty service connected.")
    await identityStorage.getByRole("button", { name: "Retry connection", exact: true }).click()
    await expect(identityStorage).toContainText("Identity mesh synced with 1 Rusty scope", { timeout: 30_000 })
    expect(personWrites).toEqual([])

    await portal.reload()
    await portal.getByRole("tab", { name: "Storage", exact: true }).click()
    await expect(identityStorage.getByText(rusty.origin, { exact: true })).toBeVisible()
    await page.reload()
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(storage.locator(".rusty-connections .rusty-connection").first().getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: 30_000 })
  } finally {
    await rusty.close()
    await portal.close()
  }
})
