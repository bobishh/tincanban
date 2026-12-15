import { readFile } from "node:fs/promises"
import { chooseAttachment } from "./support/attachmentPicker"
import { newRelayContext, relayTest as test } from "./support/irohRelay"
import { expect } from "./support/coverage"
import { addJobSearchLead, ensureJobSearchWorkspace } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"
import { approveRustyForFixture } from "./support/identityRustyFixture"

test("Given a board still references a legacy attachment, when Rusty connects, then the board syncs and the original browser can preview the file", async ({ page, baseURL }) => {
  test.setTimeout(60_000)
  await page.goto(baseURL!)
  await ensureJobSearchWorkspace(page)
  await addJobSearchLead(page, "Legacy attachment card")
  const contents = "Kept in the original browser"
  await page.evaluate(async contents => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { sha256Base64Url } = await import("/src/domain/identityCrypto.ts")
    const { BrowserMeshStore } = await import("/vendor/meta-mesh/packages/mesh-browser-store/src/index.ts")
    const app = useTincanban()
    const item = app.workspace.items[0]!
    const bytes = new TextEncoder().encode(contents)
    const sha256 = await sha256Base64Url(bytes)
    const store = new BrowserMeshStore("tincanban-attachments-v1", ["blobs"])
    await store.put("blobs", `sha256:${sha256}`, bytes)
    await app.createDocumentAsync({ itemId: item.id, kind: "attachment", title: "Legacy attachment", format: "file",
      file: { type: "blob", sha256, byteLength: bytes.length, fileName: "legacy.txt", mimeType: "text/plain" } })
  }, contents)

  const rusty = await startRustyService({}, baseURL!)
  try {
    await approveRustyForFixture(page, rusty.origin)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const sync = page.getByRole("dialog", { name: "Device sync" })
    const storage = sync.getByRole("region", { name: "Rusty", exact: true })
    await storage.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await storage.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(storage.getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(sync.getByRole("status", { name: "Board freshness" })).toHaveText(/^Rusty checked /)
    await sync.getByRole("button", { name: "Close", exact: true }).click()
    await page.getByRole("button", { name: "Open Legacy attachment card — Engineer", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview" })
    await detail.getByRole("tab", { name: "Materials", exact: true }).click()
    const attachment = detail.getByRole("group", { name: "Legacy attachment", exact: true })
    await expect(attachment.getByRole("status", { name: "Encrypted attachment coverage" })).toHaveText("Rusty backup unavailable")
    await attachment.getByRole("button", { name: "Preview", exact: true }).click()
    await expect(page.getByRole("dialog", { name: "Document preview" })).toContainText(contents)
  } finally { await rusty.close() }
})

/**
 * Complete coverage requires authenticated remote chunks or a verified receipt for every uploaded chunk.
 * The source may close before the recipient requests its first attachment byte.
 */
test("Given confirmed Rusty attachment coverage, when the source browser closes, then a fresh same-person device previews and downloads verified bytes", async ({ browser, baseURL, browserName }) => {
  test.setTimeout(browserName === "webkit" ? 240_000 : 120_000)
  const sourceContext = await newRelayContext(browser)
  const recipientContext = await newRelayContext(browser, {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    acceptDownloads: true,
  })
  const source = await sourceContext.newPage()
  const recipient = await recipientContext.newPage()
  let sourceClosed = false
  let rusty: Awaited<ReturnType<typeof startRustyService>> | undefined
  try {
    await source.addInitScript(() => {
      const post = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
        const request = (message as { request?: { kind?: string; action?: string } })?.request
        if (request?.kind === "workspace-engine" && request.action && JSON.parse(request.action).event?.type === "tickMirror") {
          sessionStorage.setItem("rusty-publish-worker", "used")
        }
        Reflect.apply(post, this, [message, ...args])
      }
    })
    await source.goto(baseURL!)
    await ensureJobSearchWorkspace(source)
    const trustedOwner = await source.evaluate(async () => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const profile = await bootstrapIdentity()
      return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
    })
    const service = await startRustyService(trustedOwner, baseURL!)
    rusty = service
    await approveRustyForFixture(source, service.origin)

    await source.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerSync = source.getByRole("dialog", { name: "Device sync" })
    await ownerSync.getByRole("button", { name: "Add someone", exact: true }).click()
    await ownerSync.getByRole("button", { name: "Add my device", exact: true }).click()
    await recipient.goto(await ownerSync.getByLabel("Pairing link").inputValue())
    const enrollment = recipient.getByRole("dialog", { name: "Device sync" })
    const replace = enrollment.getByRole("checkbox", { name: /Replace this device.s identity/ })
    // Form loading precedes identity consent; its button can remain disabled until the checkbox is checked.
    await expect(enrollment.getByRole("button", { name: "Add this device", exact: true })).toBeVisible({ timeout: 30_000 })
    if (await replace.count()) await replace.check()
    await enrollment.getByRole("button", { name: "Add this device", exact: true }).click()
    await expect(ownerSync.getByRole("button", { name: "Approve device", exact: true })).toBeVisible({ timeout: 30_000 })
    await ownerSync.getByRole("button", { name: "Approve device", exact: true }).click()
    await expect(enrollment.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
    await enrollment.getByRole("button", { name: "Close", exact: true }).click()
    await ownerSync.getByRole("button", { name: "Close", exact: true }).click()

    await source.getByRole("button", { name: /Add lead to/ }).first().click()
    const addLead = source.getByRole("dialog", { name: "Add item" })
    await addLead.getByLabel("Company *").fill("Northstar Attachment Test")
    await addLead.getByLabel("Role *").fill("Encrypted file recipient")
    await addLead.getByRole("button", { name: "Create item", exact: true }).click()
    await source.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }).click()

    const previewText = "Encrypted attachment survives source shutdown.\n"
    const payload = Buffer.concat([Buffer.from(previewText), Buffer.alloc(384 * 1024 + 19, 0x5a)])
    const detail = source.getByRole("dialog", { name: "Item overview" })
    await chooseAttachment(source, detail, {
      name: "private-transfer-fixture.txt",
      mimeType: "text/plain",
      buffer: payload,
    })
    const fileForm = detail.getByRole("form", { name: "Attach document" })
    await fileForm.getByLabel("Title").fill("Private transfer fixture")
    await fileForm.getByRole("button", { name: "Attach", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    await source.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }).click()
    const savedSourceDetail = source.getByRole("dialog", { name: "Item overview" })
    await savedSourceDetail.getByRole("tab", { name: "Materials", exact: true }).click()
    await expect(savedSourceDetail.getByRole("group", { name: "Private transfer fixture" })).toBeVisible({ timeout: 30_000 })
    await savedSourceDetail.getByRole("button", { name: "Close detail", exact: true }).click()
    await source.getByRole("button", { name: "Sync", exact: true }).click()

    const rustyPanel = source.getByRole("region", { name: "Rusty", exact: true })
    await rustyPanel.getByLabel("Address", { exact: true }).fill(service.origin)
    await rustyPanel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    // First connection registers Identity and board scopes before uploading every attachment chunk.
    await expect(rustyPanel.locator(":scope > .rusty-connections").getByText("Synced", { exact: true }))
      .toBeVisible({ timeout: browserName === "webkit" ? 60_000 : 30_000 })
    expect(await source.evaluate(() => sessionStorage.getItem("rusty-publish-worker"))).toBe("used")
    await source.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await source.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }).click()
    const sourceDetail = source.getByRole("dialog", { name: "Item overview" })
    await sourceDetail.getByRole("tab", { name: "Materials", exact: true }).click()
    const attachment = sourceDetail.getByRole("group", { name: "Private transfer fixture" })
    await expect(attachment.getByRole("status", { name: "Encrypted attachment coverage" }))
      .toHaveText("Complete on Rusty", { timeout: 30_000 })

    await recipient.getByRole("button", { name: "Menu", exact: true }).click()
    await recipient.getByRole("button", { name: "Sync", exact: true }).click()

    const recipientRusty = recipient.getByRole("region", { name: "Rusty", exact: true })
    await expect(recipientRusty.locator(":scope > .rusty-connections").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await recipient.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await expect(recipient.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }))
      .toBeVisible({ timeout: 30_000 })
    await recipient.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }).click()
    const recipientDetail = recipient.getByRole("dialog", { name: "Item overview" })
    await recipientDetail.getByRole("tab", { name: "Materials", exact: true }).click()
    const recipientAttachment = recipientDetail.getByRole("group", { name: "Private transfer fixture" })
    // The recipient verifies the remote file from the admitted descriptor.
    await expect(recipientAttachment.getByRole("status", { name: "Encrypted attachment coverage" }))
      .toHaveText("Complete on Rusty", { timeout: 30_000 })
    const localBytesBeforeClose = await recipient.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { blobDescriptor, readStoredAttachment } = await import("/src/attachments.ts")
      const doc = useTincanban().getActiveDoc()!
      const attachment = Object.values(doc.entities).find(entity => entity.kind === "document" && entity.title === "Private transfer fixture")
      if (!attachment || attachment.kind !== "document" || !attachment.file) throw new Error("Replicated blob attachment reference is missing")
      const descriptor = blobDescriptor(attachment.file)
      if (!descriptor) throw new Error("Replicated attachment has no usable blob descriptor")
      return readStoredAttachment(descriptor)
    })
    expect(localBytesBeforeClose).toBeUndefined()

    // Opening item details only reads reference metadata; preview is the first byte request.
    await recipientDetail.getByRole("button", { name: "Close detail", exact: true }).click()
    await sourceContext.close()
    sourceClosed = true
    await recipient.getByRole("button", { name: "Open Northstar Attachment Test — Encrypted file recipient", exact: true }).click()
    const remoteDetail = recipient.getByRole("dialog", { name: "Item overview" })
    await remoteDetail.getByRole("tab", { name: "Materials", exact: true }).click()
    const remoteAttachment = remoteDetail.getByRole("group", { name: "Private transfer fixture" })
    await remoteAttachment.getByRole("button", { name: "Preview", exact: true }).click()
    await expect(recipient.getByRole("dialog", { name: "Document preview" })).toContainText(previewText.trim(), { timeout: 30_000 })
    await expect(recipient.getByRole("dialog", { name: "Document preview" })).toContainText("Showing the beginning of this file")
    expect(await recipient.locator(".document-preview-text").textContent()).toHaveLength(32 * 1024)
    await recipient.getByRole("dialog", { name: "Document preview" }).getByRole("button", { name: "Close", exact: true }).click()

    const downloadStarted = recipient.waitForEvent("download")
    await remoteAttachment.getByRole("button", { name: "Download", exact: true }).click()
    const download = await downloadStarted
    expect(download.suggestedFilename()).toBe("private-transfer-fixture.txt")
    const downloadedPath = await download.path()
    expect(downloadedPath).toBeTruthy()
    expect(await readFile(downloadedPath!)).toEqual(payload)
  } finally {
    if (!sourceClosed) await sourceContext.close()
    await recipientContext.close()
    await rusty?.close()
  }
})

test("Given file uploads are unavailable, when a card is edited, then its metadata still replicates and the file never claims complete coverage", async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  await page.goto(baseURL!)
  await ensureJobSearchWorkspace(page)
  const owner = await page.evaluate(async () => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const profile = await bootstrapIdentity()
    return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
  })
  const rusty = await startRustyService(owner, baseURL!)
  try {
    await approveRustyForFixture(page, rusty.origin)
    await page.route("**/v2/scopes/*/blob-chunks/*", async route => {
      if (route.request().method() === "PUT") await route.fulfill({ status: 503, contentType: "application/json",
        body: JSON.stringify({ message: "Attachment storage temporarily unavailable" }) })
      else await route.continue()
    })
    let metadataUploads = 0
    page.on("response", response => {
      if (response.ok() && response.request().method() === "PUT" && /\/objects\//.test(response.url())) metadataUploads++
    })
    await page.getByRole("button", { name: /Add lead to/ }).first().click()
    const create = page.getByRole("dialog", { name: "Add item" })
    await create.getByLabel("Company *").fill("File failure fixture")
    await create.getByLabel("Role *").fill("Independent card save")
    await create.getByRole("button", { name: "Create item", exact: true }).click()
    const open = page.getByRole("button", { name: "Open File failure fixture — Independent card save", exact: true })
    await open.click()
    const detail = page.getByRole("dialog", { name: "Item overview" })
    await chooseAttachment(page, detail, { name: "pending.txt", mimeType: "text/plain", buffer: Buffer.from("Pending encrypted file") })
    const form = detail.getByRole("form", { name: "Attach document" })
    await form.getByLabel("Title").fill("Pending private file")
    await form.getByRole("button", { name: "Attach", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    await page.getByRole("button", { name: "Sync", exact: true }).click()

    const panel = page.getByRole("region", { name: "Rusty", exact: true })
    await panel.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(panel.locator(":scope > .rusty-connections").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await open.click()
    const materials = detail.getByRole("tab", { name: "Materials", exact: true })
    await materials.click()
    const status = detail.getByRole("group", { name: "Pending private file" }).getByRole("status", { name: "Encrypted attachment coverage" })
    await expect(status).toContainText("Rusty unavailable", { timeout: 30_000 })
    await expect(status).not.toContainText("Complete on Rusty")
    await detail.getByRole("tab", { name: "Overview", exact: true }).click()
    const before = metadataUploads
    await detail.getByRole("textbox", { name: "Quick note", exact: true }).fill("Card saves while file upload waits")
    await detail.getByRole("button", { name: "Add note", exact: true }).click()
    await expect(detail.getByRole("textbox", { name: "Quick note", exact: true })).toHaveValue("")
    await expect.poll(() => metadataUploads, { timeout: 30_000 }).toBeGreaterThan(before)
    await materials.click()
    await expect(status).not.toContainText("Complete on Rusty")
  } finally { await rusty.close() }
})
