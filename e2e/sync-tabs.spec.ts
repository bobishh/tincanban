import { expect, test } from "./support/coverage"

for (const width of [1280, 390]) test(`Given a board at ${width}px, when Sync opens, then participants and persistent storage share one screen and backups live in Settings`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 })
  await page.goto("/")
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  if (width < 640) {
    await page.getByRole("button", { name: "Menu", exact: true }).click()
    await page.getByRole("button", { name: "Sync", exact: true }).click()
  } else await page.getByRole("button", { name: "Sync", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await expect(page.locator(".mobile-drawer-root")).toHaveCount(0)
  await expect(dialog.getByRole("tab")).toHaveCount(0)
  await expect(dialog.getByRole("list", { name: "Mesh members" })).toBeVisible()
  const members = dialog.getByRole("list", { name: "Mesh members" })
  const storage = dialog.getByRole("region", { name: "Persistent storage", exact: true })
  if (width >= 1000) await dialog.getByRole("button", { name: "Maximize window", exact: true }).click()
  await expect.poll(async () => {
    const peopleBox = await members.boundingBox(), storageBox = await storage.boundingBox()
    if (!peopleBox || !storageBox) return false
    return width >= 1000 ? peopleBox.x + peopleBox.width <= storageBox.x
      : storageBox.y >= peopleBox.y + peopleBox.height
  }).toBe(true)
  await expect(dialog.getByRole("region", { name: "Rusty", exact: true }).getByLabel("Address", { exact: true })).toBeVisible()
  await expect(dialog.getByRole("button", { name: /(?:Start|Stop) live sync/ })).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: "Export .tincanban", exact: true })).toHaveCount(0)
  await expect(dialog.getByRole("region", { name: "Ownership succession" })).toHaveCount(0)
  const self = dialog.locator(".mesh-member").filter({ hasText: "owner" }).first()
  const details = self.getByRole("region", { name: /^Details and actions for / })
  await expect(details).toBeHidden()
  await self.locator("summary").click()
  await expect(details.getByText("This browser", { exact: true })).toBeVisible()
  await expect(details.locator("details.mesh-device-details")).toHaveCount(0)
  await expect(details.locator(".mesh-device-details code")).toBeVisible()
  await expect(details.locator(".mesh-device-details")).toContainText(/Likely (Chrome|Safari|Firefox|Browser)|Browser \/ OS unknown/)
  expect(await self.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await expect(dialog.getByRole("button", { name: "Remove my device", exact: true })).toHaveCount(0)
  await self.locator("summary").click()
  await expect(details).toBeHidden()
  await page.screenshot({ animations: "disabled", path: info.outputPath(`sync-${width}.png`) })
  if (width >= 1000) {
    await dialog.getByRole("button", { name: "Restore window size", exact: true }).click()
    await expect.poll(async () => {
      const peopleBox = await members.boundingBox(), storageBox = await storage.boundingBox()
      return Boolean(peopleBox && storageBox && storageBox.y >= peopleBox.y + peopleBox.height)
    }).toBe(true)
  }
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("tab", { name: "Workspace", exact: true }).click()
  await expect(settings.getByRole("button", { name: "Export .tincanban", exact: true })).toBeVisible()
  await expect(settings.getByRole("button", { name: "Import as new board", exact: true })).toBeVisible()
  await settings.getByRole("tab", { name: "Identity", exact: true }).click()
  await expect(settings.getByRole("region", { name: "Private workspace recovery" })).toBeVisible()
})

for (const width of [1280, 390]) test(`Given Rusty is unavailable at ${width}px, when connecting, then pending and failure preserve participants on the same screen`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 })
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.goto("/")
  if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click()
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  const dialog = page.getByRole("dialog", { name: "Device sync" })
  const self = dialog.locator(".mesh-member").filter({ hasText: "owner" }).first()
  await expect(self.getByRole("region", { name: /^Details and actions for / })).toBeHidden()
  const panel = dialog.getByRole("region", { name: "Rusty", exact: true })
  await panel.getByLabel("Address", { exact: true }).fill("https://rusty.invalid")
  // Scope the network fault to adding the server, after the local board is ready.
  await page.route("https://rusty.invalid/**", async route => { await gate; await route.abort() })
  await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
  await expect(panel.getByRole("button", { name: "Add Rusty", exact: true })).toBeDisabled()
  await page.screenshot({ animations: "disabled", path: info.outputPath("sync-pending.png") })
  release()
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(panel.getByRole("button", { name: "Add Rusty", exact: true })).toBeEnabled()
  await expect(dialog.getByRole("list", { name: "Mesh members" })).toBeVisible()
  await expect(self.getByRole("region", { name: /^Details and actions for / })).toBeHidden()
})

test("Given a restored board with an offline participant and a saved browser, when opening Sync, then show connected browsers and explain unavailable revocation", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  await page.evaluate(async () => {
    const { useTincanban } = await import("/src/state.ts")
    const { createRecoverableIdentity } = await import("/vendor/meta-mesh/packages/mesh-identity/src/index.ts")
    const { createWorkspaceGrant } = await import("/src/app/peer/meshRecords.ts")
    const { certHashDefault, createDelegatedCertificate, defaultProofStore } = await import("/src/domain/proofs.ts")
    const { signEnvelope } = await import("/src/domain/identity.ts")
    const { registerDeviceInRoot } = await import("/src/domain/personalRoot.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { receiveChat } = await import("/src/chat/service.ts")
    const { workspaceChatRoomId } = await import("/src/domain/workspaceChatRoom.ts")
    const app = useTincanban(), doc = app.getActiveDoc()!, owner = app.getCurrentProfile()!
    const editor = (await createRecoverableIdentity("better", "Ray")).profile
    const previousBrowser = (await createRecoverableIdentity("better", "Previous browser")).profile.device
    const certificate = await createDelegatedCertificate(owner.privateKeys.devicePrivateKey, owner.device.deviceId,
      owner.identity.personId, previousBrowser.deviceId, previousBrowser.publicKey, await certHashDefault(owner.certificate))
    const certificateHash = await certHashDefault(certificate)
    await defaultProofStore.putCertificate(certificateHash, certificate)
    await defaultStorage.updatePersonalRootForIdentity(owner.identity.personId, root => {
      if (!root) throw new Error("Missing personal root")
      registerDeviceInRoot(root, { ...previousBrowser, displayName: "Previous browser", certificateHash, addedAt: "2025-01-01T12:00:00.000Z" })
      return root
    })
    const grant = await createWorkspaceGrant(owner, doc.id, editor.identity.personId, "editor")
    await defaultProofStore.putGrant(grant.payload.grantId, grant)
    const signed = await signEnvelope(editor.privateKeys.devicePrivateKey, { kind: "chat-profile", version: 1,
      workspaceId: workspaceChatRoomId(doc), personId: editor.identity.personId, deviceId: editor.device.deviceId,
      id: `${editor.device.deviceId}:${crypto.randomUUID()}`, createdAt: new Date().toISOString(), text: "Ray", revision: 1,
    }, editor.device.deviceId)
    await receiveChat(doc.id, { version: 1, profiles: [{ signed, publicKey: editor.identity.publicKey,
      certificates: [editor.certificate], authority: { publicKey: owner.identity.publicKey,
        certificates: [owner.certificate], grant } }], messages: [], typing: [] }, true)
  })
  await page.reload()
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  await page.getByRole("button", { name: "Menu", exact: true }).click()
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Device sync" })
  const self = dialog.locator(".mesh-member").filter({ hasText: "· You" })
  await expect(self).toContainText("1 browser open · You")
  await self.locator("summary").click()
  await expect(self.locator("details")).toHaveAttribute("open", "")
  const previousBrowser = self.getByRole("list", { name: /^Device access for / }).getByRole("listitem").filter({ hasText: "Previous browser" })
  await expect(previousBrowser.getByText("Previous browser", { exact: true })).toBeVisible()
  await expect(previousBrowser.getByText("Offline", { exact: true })).toBeVisible()
  await expect(previousBrowser.getByText(/^Registered .*2025/)).toBeVisible()
  await previousBrowser.getByRole("button", { name: "Remove my device", exact: true }).click()
  const review = page.getByRole("dialog", { name: "Remove my device confirmation" })
  await expect(review.getByRole("alert")).toContainText("No authorized workspace or Rusty access available to revoke")
  await expect(review.getByRole("button", { name: "Confirm removal of my device", exact: true })).toHaveCount(0)
  await expect(review.getByRole("button", { name: "Retry review", exact: true })).toBeEnabled()
  await review.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(previousBrowser.getByRole("alert")).toHaveCount(0)
  const participant = dialog.locator(".mesh-member").filter({ hasText: "Ray" })
  await expect(participant).toContainText("No browsers connected")
  await expect(participant).toContainText("editor")
  await expect(participant.getByRole("region", { name: "Details and actions for Ray", exact: true })).toBeHidden()
  await participant.locator("summary").click()
  await expect(participant.getByRole("region", { name: "Details and actions for Ray", exact: true })).toBeVisible()
  await expect(participant.getByRole("list", { name: "Device access for Ray", exact: true })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("restored-participant.png"), animations: "disabled" })
})
