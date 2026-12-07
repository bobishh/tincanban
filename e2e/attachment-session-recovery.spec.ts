import { openSettingsFromSync } from "./support/settingsNavigation"
import { chooseAttachment } from "./support/attachmentPicker"
import { newRelayContext, relayTest as test } from "./support/irohRelay"
import { readFile } from "node:fs/promises"
import { expect, type Page } from "./support/coverage"
import { createJobSearchWorkspace, ensureJobSearchWorkspace, addJobSearchLead } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"
import { approveRustyForFixture } from "./support/identityRustyFixture"
import { captureHistoryBackupProgress } from "./support/historyBackupProgress"
import { downloadPrivateWorkspaceRecovery } from "./support/workspaceRecoveryDownload"

// This suite passes recovery words between isolated contexts; never retain trace snapshots of them.
test.use({ trace: "off" })

const attachmentTitle = "Session recovery file"
const attachmentName = "session-recovery.txt"

type AttachmentRecoveryGate = {
  armed: boolean
  started: boolean
  held: boolean
  resets: number
  releaseResponse: Promise<void>
  release(): void
  closeConnection?: () => Promise<void>
  firstConnection?: unknown
  responseHeld?: boolean
  reconnected?: boolean
  failures?: Array<{ name?: string; message?: string }>
}

declare global {
  interface Window {
    __TINCANBAN_ATTACHMENT_RECOVERY_GATE__?: AttachmentRecoveryGate
    __TINCANBAN_ATTACHMENT_RECOVERY_SENTINEL__?: string
  }
}

async function addLead(page: Page, company: string) {
  await ensureJobSearchWorkspace(page)
  await page.getByRole("button", { name: /Add lead to/ }).first().click()
  await page.getByLabel("Company *").fill(company)
  await page.getByLabel("Role *").fill("Engineer")
  await page.getByRole("button", { name: "Create item" }).click()
  await page.getByRole("button", { name: "Close detail" }).click()
}

async function pairWorkspace(host: Page, guest: Page) {
  await host.getByRole("button", { name: "Sync", exact: true }).click()
  const hostDialog = host.getByRole("dialog", { name: "Device sync" })
  await hostDialog.getByRole("button", { name: "Add someone" }).click()
  await hostDialog.getByRole("button", { name: "Generate link" }).click()
  const invite = await hostDialog.getByLabel("Pairing link").inputValue()
  await guest.goto(invite)
  const guestDialog = guest.getByRole("dialog", { name: "Device sync" })
  await guestDialog.getByRole("button", { name: "Accept and join" }).click()
  await host.getByLabel("Participant role").selectOption("editor")
  await host.getByRole("button", { name: "Approve access" }).click()
  await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })
  await expect(guest.getByLabel("Workspace role: editor")).toBeVisible()
  if (await guestDialog.isVisible()) await guestDialog.getByRole("button", { name: "Close", exact: true }).first().click()
  if (await hostDialog.isVisible()) await hostDialog.getByRole("button", { name: "Close", exact: true }).first().click()
}

test("Given a shared board uses Iroh relay, when WebRTC becomes available, then preview works and board sync stays available", async ({ page, browser, context }) => {
  test.setTimeout(90_000)
  const guestContext = await newRelayContext(browser)
  try {
    for (const fixture of [context, guestContext]) {
      await fixture.addInitScript(() => {
        const rtc = globalThis.RTCPeerConnection
        let enabled = false
        globalThis.addEventListener("fixture-enable-webrtc", () => { enabled = true })
        Object.defineProperty(globalThis, "RTCPeerConnection", { get: () => enabled ? rtc : undefined })
      })
      await fixture.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
    }
    const guest = await guestContext.newPage()
    await page.goto("/")
    await addLead(page, "Relay-only attachment")
    await page.getByRole("button", { name: "Open Relay-only attachment — Engineer" }).click()
    const item = page.getByRole("dialog", { name: "Item overview" })
    await chooseAttachment(page, item, {
      name: attachmentName, mimeType: "text/plain", buffer: Buffer.from("Private attachment fixture"),
    })
    const form = item.getByRole("form", { name: "Attach document" })
    await form.getByLabel("Title").fill(attachmentTitle)
    await form.getByRole("button", { name: "Attach" }).click()
    await item.getByRole("tab", { name: "Materials", exact: true }).click()
    await expect(item.getByRole("group", { name: attachmentTitle })).toBeVisible()
    await item.getByRole("button", { name: "Close detail", exact: true }).click()

    await pairWorkspace(page, guest)
    await guest.getByRole("button", { name: "Open Relay-only attachment — Engineer" }).click()
    await guest.getByRole("dialog", { name: "Item overview" }).getByRole("tab", { name: "Materials", exact: true }).click()
    await guest.getByRole("group", { name: attachmentTitle }).getByRole("button", { name: "Preview" }).click()
    await expect(guest.getByRole("dialog", { name: "Document preview" })
      .getByText("File unavailable from Rusty and connected devices. Retry when a connection is available.")).toBeVisible({ timeout: 20_000 })
    await expect(guest.getByLabel("Mesh connected")).toBeVisible()
    await Promise.all([page, guest].map(tab => tab.evaluate(() => globalThis.dispatchEvent(new Event("fixture-enable-webrtc")))))
    const preview = guest.getByRole("dialog", { name: "Document preview" })
    await preview.getByRole("button", { name: "Close", exact: true }).click()
    await guest.getByRole("group", { name: attachmentTitle }).getByRole("button", { name: "Preview" }).click()
    await expect(preview.getByText("Private attachment fixture", { exact: true })).toBeVisible({ timeout: 20_000 })
  } finally {
    await guestContext.close()
  }
})

test("Given a multi-chunk attachment transfer loses its stream, when the recipient reconnects, then preview and download recover without publishing partial bytes", { tag: "@live-distributed" }, async ({ browser, page }) => {
  test.setTimeout(120_000)
  await page.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
  await page.goto("/")
  await addLead(page, "Attachment recovery")
  await page.getByRole("button", { name: "Open Attachment recovery — Engineer" }).click()
  const item = page.getByRole("dialog", { name: "Item overview" })
  const fileBytes = Buffer.from("stream recovery payload\n".repeat(40_000))
  await chooseAttachment(page, item, {
    name: attachmentName,
    mimeType: "text/plain",
    buffer: fileBytes,
  })
  const attachmentForm = item.getByRole("form", { name: "Attach document" })
  await attachmentForm.getByLabel("Title").fill(attachmentTitle)
  await attachmentForm.getByRole("button", { name: "Attach" }).click()
  await item.getByRole("tab", { name: "Materials", exact: true }).click()
  await expect(item.getByRole("group", { name: attachmentTitle })).toBeVisible()
  await item.getByRole("button", { name: "Close detail", exact: true }).click()

  const descriptor = await page.evaluate(async title => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const doc = useTincanban().getActiveDoc()
    if (!doc) throw new Error("Active workspace document is missing")
    const document = Object.values(doc.entities)
      .find(entity => entity.kind === "document" && entity.title === title)
    if (!document?.file) throw new Error("Saved attachment reference is missing")
    const descriptor = (await import("/src/attachments.ts")).blobDescriptor(document.file)
    if (!descriptor) throw new Error("Saved attachment descriptor is missing")
    return descriptor
  }, attachmentTitle)
  expect(descriptor).toMatchObject({ name: attachmentName, size: fileBytes.byteLength })
  expect(fileBytes.byteLength).toBeGreaterThan(2 * 256 * 1024)

  const guestContext = await newRelayContext(browser, { acceptDownloads: true })
  await guestContext.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
  const guest = await guestContext.newPage()
  await guest.route("**/mesh-blob/src/index.ts*", async route => {
    const response = await route.fetch()
    const source = await response.text()
    if (!/export\s+async\s+function\s+requestBlob\s*\(/.test(source)) {
      throw new Error("Vite mesh-blob module has no requestBlob function to instrument")
    }
    const instrumented = `${source}\n;(() => {
      const originalRequestBlob = requestBlob
      const observeRequest = async function(...args) {
        try { return await originalRequestBlob.apply(this, args) }
        catch (error) {
          const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
          if (gate) (gate.failures ??= []).push({ message: String(error) })
          throw error
        }
      }
      requestBlob = async function(connection, secret, profile, scopeId, descriptor, options) {
        const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
        if (!gate?.armed || descriptor.name !== "${attachmentName}") {
          return observeRequest.call(this, connection, secret, profile, scopeId, descriptor, options)
        }
        if (gate.started) {
          if (connection !== gate.firstConnection) gate.reconnected = true
          return observeRequest.call(this, connection, secret, profile, scopeId, descriptor, options)
        }
        gate.started = true
        gate.firstConnection = connection
        const originalClose = connection.close.bind(connection)
        gate.closeConnection = () => originalClose()
        const requestConnection = {
          openStream: async function(...streamArgs) {
            const stream = await connection.openStream.apply(connection, streamArgs)
            if (gate.responseHeld) return stream
            const originalRead = stream.read
            const originalReset = stream.reset
            return {
              send: (...sendArgs) => stream.send.apply(stream, sendArgs),
              closeSend: (...closeArgs) => stream.closeSend.apply(stream, closeArgs),
              read: async (...readArgs) => {
                gate.responseHeld = true
                const response = Promise.resolve().then(() => originalRead.apply(stream, readArgs))
                response.then(() => undefined, () => undefined)
                gate.held = true
                await gate.releaseResponse
                return response
              },
              ...(typeof originalReset === "function" ? {
                reset: async (...resetArgs) => {
                  try { return await originalReset.apply(stream, resetArgs) }
                  finally { gate.resets += 1 }
                },
              } : {}),
            }
          }
        }
        return observeRequest.call(this, requestConnection, secret, profile, scopeId, descriptor, options)
      }
    })()`
    await route.fulfill({ response, body: instrumented })
  })

  try {
    await pairWorkspace(page, guest)
    await guest.getByRole("button", { name: "Open Attachment recovery — Engineer" }).click()
    await guest.getByRole("dialog", { name: "Item overview" }).getByRole("tab", { name: "Materials", exact: true }).click()
    const remoteAttachment = guest.getByRole("group", { name: attachmentTitle })
    const expectedPreview = fileBytes.subarray(0, 32 * 1024).toString("utf8")
    await guest.evaluate(() => {
      let release!: () => void
      const releaseResponse = new Promise<void>(resolve => { release = resolve })
      window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__ = {
        armed: true,
        started: false,
        held: false,
        resets: 0,
        releaseResponse,
        release: () => release(),
      }
      window.__TINCANBAN_ATTACHMENT_RECOVERY_SENTINEL__ = "recipient route stayed mounted"
    })

    await remoteAttachment.getByRole("button", { name: "Preview" }).click()
    const preview = guest.getByRole("dialog", { name: "Document preview" })
    await expect.poll(() => guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.held)).toBe(true)
    await expect.poll(async () => guest.evaluate(async descriptorInput => {
      const { readStoredAttachment } = await import("/src/attachments.ts")
      return (await readStoredAttachment(descriptorInput)) !== undefined
    }, descriptor)).toBe(false)

    await guest.evaluate(async () => {
      const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
      if (!gate.closeConnection) throw new Error("The real stream connection was not captured")
      await gate.closeConnection()
    })
    await expect.poll(() => guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.resets)).toBeGreaterThan(0)
    await expect.poll(() => guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.reconnected)).toBe(true)
    await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })
    await guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.release())

    try {
      await expect.poll(async () => {
        const [text] = await preview.locator("pre.document-preview-text").allTextContents()
        if (text === undefined) return "preview missing"
        return text === expectedPreview ? "preview matches" : `preview differs (${text.length} of ${expectedPreview.length} characters)`
      }, { timeout: 30_000 }).toBe("preview matches")
    } catch (error) {
      const failures = await guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.failures ?? [])
      throw new Error(`Attachment preview failed after reconnect; request failures: ${JSON.stringify(failures)}`, { cause: error })
    }
    await expect(preview.getByText("Showing the beginning of this file. Download to read the full text.", { exact: true })).toBeVisible()
    expect(await guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_SENTINEL__)).toBe("recipient route stayed mounted")
    await preview.getByRole("button", { name: "Close" }).click()

    const downloadStarted = guest.waitForEvent("download")
    await remoteAttachment.getByRole("button", { name: "Download" }).click()
    const download = await downloadStarted
    expect(download.suggestedFilename()).toBe(attachmentName)
    const downloadedPath = await download.path()
    expect(downloadedPath).toBeTruthy()
    expect(await readFile(downloadedPath!)).toEqual(fileBytes)
    await expect(guest.getByRole("button", { name: "Open Attachment recovery — Engineer" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Open Attachment recovery — Engineer" })).toBeVisible()
    await expect.poll(async () => guest.evaluate(async descriptorInput => {
      const { readStoredAttachment } = await import("/src/attachments.ts")
      return (await readStoredAttachment(descriptorInput)) !== undefined
    }, descriptor)).toBe(true)
  } finally {
    await guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.release?.()).catch(() => {})
    await guestContext.close()
  }
})

test("Given an owner with two archived history generations, when adding my phone, then its full backup restores an original version without the owner device or Rusty", { tag: ["@live-distributed", "@nightly-distributed"] }, async ({ browser, baseURL, browserName }, testInfo) => {
  // Keep each operation's deadline; allow WebKit time for the complete two-generation flow.
  test.setTimeout(browserName === "webkit" ? 360_000 : 210_000)
  const sourceContext = await newRelayContext(browser, { acceptDownloads: true })
  const phoneContext = await newRelayContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const source = await sourceContext.newPage()
  const attachBackupProgress = await captureHistoryBackupProgress(source, testInfo)
  const phone = await phoneContext.newPage()
  let workspaceRecoveryBytes: Buffer | undefined
  let workspaceRecoveryWords: string
  let sourceClosed = false
  let rusty: Awaited<ReturnType<typeof startRustyService>> | undefined
  try {
    await source.goto(baseURL!)
    await createJobSearchWorkspace(source, "Enrolled phone history")
    await expect(source.getByLabel("Workspace role: owner", { exact: true })).toBeVisible({ timeout: 15_000 })
    const trustedOwner = await source.evaluate(async () => {
      const profile = await (await import("/src/domain/identity.ts")).bootstrapIdentity()
      return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
    })
    rusty = await startRustyService(trustedOwner, baseURL!)
    await approveRustyForFixture(source, rusty.origin)
    await source.getByRole("button", { name: "Add lead to Lead", exact: true }).click()
    const add = source.getByRole("dialog", { name: "Add item" })
    await add.getByLabel("Company *").fill("Enrolled history")
    await add.getByLabel("Role *").fill("Original position")
    await add.getByRole("button", { name: "Create item", exact: true }).click()
    const detail = source.getByRole("dialog", { name: "Item overview" })
    if (!await detail.isVisible()) await source.getByRole("button", { name: "Open Enrolled history — Original position", exact: true }).click()
    await detail.getByRole("button", { name: "Edit", exact: true }).click()
    const edit = source.getByRole("dialog", { name: "Edit item" })
    await edit.getByLabel("Role *").fill("Current position")
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    await source.getByRole("button", { name: "Sync", exact: true }).click()
    const host = source.getByRole("dialog", { name: /^(Device sync|Settings)$/ })

    const panel = host.getByRole("region", { name: "Rusty", exact: true })
    await panel.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(panel.locator(":scope > .rusty-connections").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await openSettingsFromSync(source, "Workspace")
    const maintenance = source.getByRole("dialog", { name: "Settings", exact: true }).getByRole("region", { name: "Workspace history" })
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" }).or(maintenance.getByRole("alert")))
      .toBeVisible({ timeout: 60_000 })
    await expect(maintenance.getByRole("alert"), (await maintenance.getByRole("alert").allTextContents()).join(" ")).toHaveCount(0)
    await host.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    await source.getByRole("button", { name: "Open Enrolled history — Current position", exact: true }).click()
    await detail.getByRole("button", { name: "Edit", exact: true }).click()
    await edit.getByLabel("Role *").fill("Latest position")
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    await source.getByRole("button", { name: "Sync", exact: true }).click()

    await expect(panel.locator(":scope > .rusty-connections").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await openSettingsFromSync(source, "Workspace")
    // The local checkpoint completes while its optional storage copy waits.
    let releaseSync!: () => void
    const pendingSync = new Promise<void>(resolve => { releaseSync = resolve })
    let heldSync = false
    const requests = `${rusty.origin}/**`
    await source.route(requests, async route => {
      if (!heldSync && route.request().method() !== "OPTIONS") {
        heldSync = true
        await pendingSync
      }
      await route.continue()
    })
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    try {
      await expect.poll(() => heldSync).toBe(true)
      await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" })).toBeVisible()
    } finally {
      releaseSync()
      await source.unroute(requests)
    }
    await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" }).or(maintenance.getByRole("alert")))
      .toBeVisible({ timeout: 60_000 })
    await expect(maintenance.getByRole("alert"), (await maintenance.getByRole("alert").allTextContents()).join(" ")).toHaveCount(0)
    await host.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    await source.getByRole("button", { name: "Sync", exact: true }).click()
    await host.getByRole("button", { name: "Add someone", exact: true }).click()
    await host.getByRole("button", { name: "Add my device", exact: true }).click()
    await phone.goto(await host.getByLabel("Pairing link").inputValue())
    const enrollment = phone.getByRole("dialog", { name: "Device sync" })
    await expect(enrollment.getByRole("button", { name: "Add this device", exact: true })).toBeVisible()
    const replace = enrollment.getByRole("checkbox", { name: /Replace this device.s identity/ })
    if (await replace.count()) await replace.check()
    await enrollment.getByRole("button", { name: "Add this device", exact: true }).click()
    await expect(host.getByRole("button", { name: "Approve device", exact: true })).toBeVisible({ timeout: 30_000 })
    await host.getByRole("button", { name: "Approve device", exact: true }).click()
    await expect(enrollment.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
    await enrollment.getByRole("button", { name: "Close", exact: true }).click()
    await phone.getByRole("button", { name: "Menu", exact: true }).click()
    await phone.getByRole("button", { name: "Sync", exact: true }).click()
    const phoneSync = phone.getByRole("dialog", { name: "Device sync" })

    await expect(phoneSync.getByRole("region", { name: "Rusty", exact: true }).locator(":scope > .rusty-connections")
      .getByText("Synced", { exact: true })).toBeVisible({ timeout: testInfo.project.name.includes("webkit") ? 60_000 : 30_000 })

    await host.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    await source.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerSync = await openSettingsFromSync(source, "Identity")
    const ownerBackups = ownerSync.getByRole("region", { name: "Private workspace recovery" })
    // Full recovery verifies both generations before publishing the encrypted file.
    // Enrollment may finish a protected admission-checkpoint refresh during capture.
    // Observe that explicit rejection and retry a fresh full file; all attempts share 60 seconds.
    const ownerBackup = await downloadPrivateWorkspaceRecovery(source, ownerBackups)
      .catch(async error => { await attachBackupProgress(); throw error })
    workspaceRecoveryBytes = await readFile((await ownerBackup.path())!)
    workspaceRecoveryWords = await ownerBackups.getByLabel("Recovery words", { exact: true }).inputValue()
    await ownerBackups.locator('input[type="file"]').setInputFiles({ name: "two-generations.jsonl", mimeType: "application/x-tincanban-history-recovery+jsonl", buffer: workspaceRecoveryBytes })
    await ownerBackups.getByLabel("Recovery words to inspect").fill(workspaceRecoveryWords)
    await ownerBackups.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
    await expect(ownerBackups.getByText("Coverage: Complete backup", { exact: true })).toBeVisible({ timeout: 30_000 })
    await ownerSync.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    await sourceContext.close()
    sourceClosed = true
    await rusty.close()
    rusty = undefined

    const phoneSettings = await openSettingsFromSync(phone, "Identity")
    const phoneBackups = phoneSettings.getByRole("region", { name: "Private workspace recovery" })
    await expect(phoneBackups.getByRole("button", { name: "Create private recovery backup", exact: true })).toBeDisabled()
    await expect(phoneBackups.getByText("Identity root private key is unavailable on this device. Backup creation requires that key. You can inspect and restore existing backups here.", { exact: true })).toBeVisible()
    await phoneBackups.locator('input[type="file"]').setInputFiles({ name: "two-generations.jsonl", mimeType: "application/x-tincanban-history-recovery+jsonl", buffer: workspaceRecoveryBytes! })
    await phoneBackups.getByLabel("Recovery words to inspect").fill(workspaceRecoveryWords)
    await phoneBackups.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
    await expect(phoneBackups.getByText("Coverage: Complete backup", { exact: true })).toBeVisible({ timeout: 30_000 })
    await phoneBackups.getByRole("checkbox", { name: "Replace an existing local copy of this workspace", exact: true }).check()
    await phoneBackups.getByRole("button", { name: "Restore recovered workspace", exact: true }).click()
    await expect(phoneBackups.getByText("Workspace recovery restored", { exact: true })).toBeVisible({ timeout: 60_000 })
    await phoneSettings.getByRole("button", { name: "Dismiss", exact: true }).click()
    await phone.getByRole("button", { name: "Open Enrolled history — Latest position", exact: true }).click()
    const phoneDetail = phone.getByRole("dialog", { name: "Item overview" })

    await phoneDetail.getByRole("tab", { name: "History", exact: true }).click()
    const phoneHistory = phoneDetail.getByRole("region", { name: "Item history", exact: true })
    const original = phoneHistory.locator(".item-history-entry").filter({ hasText: "Create item" })
    const historyEntries = phoneHistory.locator(".item-history-entry")
    for (let page = 0; page < 4 && !(await original.count()); page++) {
      const before = await historyEntries.count()
      await phoneHistory.getByRole("button", { name: "Load earlier history", exact: true }).click()
      await expect(phoneHistory.getByRole("status").filter({ hasText: "Reading archived versions…" }))
        .toHaveCount(0, { timeout: 30_000 })
      await expect(phoneHistory.getByRole("alert"), (await phoneHistory.getByRole("alert").allTextContents()).join(" ")).toHaveCount(0)
      await expect.poll(() => historyEntries.count(), { timeout: 15_000 }).toBeGreaterThan(before)
    }
    await expect(original.getByRole("button", { name: "Restore this version", exact: true })).toBeVisible({ timeout: 30_000 })
    await original.getByRole("button", { name: "Restore this version", exact: true }).click()
    await expect(phoneHistory.getByText("Version restored", { exact: true })).toBeVisible({ timeout: 30_000 })

    await phoneDetail.getByRole("button", { name: "Dismiss", exact: true }).click()
    await expect(phone.getByRole("button", { name: "Open Enrolled history — Original position", exact: true })).toBeVisible()
  } finally {
    if (!sourceClosed) await sourceContext.close()
    await phoneContext.close()
    await rusty?.close()
  }
})


test("Given a private board archived without a storage connection, when a new editor joins, then it receives the signed basis and can restore earlier history", async ({ page, browser }, testInfo) => {
  test.setTimeout(120_000)
  const editorContext = await newRelayContext(browser)
  try {
    const editor = await editorContext.newPage()
    await editor.addInitScript(() => {
      const post = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
        const request = (message as { request?: { kind?: string; basis?: { peerReceiveId?: string } } }).request
        if (request?.kind === "peer-history-receive" || request?.kind === "peer-history-activate") {
          sessionStorage.setItem(`${request.kind}-worker`, "used")
        }
        if (request?.kind === "incoming-workspace-preflight" && request.basis?.peerReceiveId) {
          sessionStorage.setItem("peer-history-preflight-worker", "used")
        }
        if ((message as { kind?: string }).kind === "archived-history-list" && !sessionStorage.getItem("archive-reader-worker-interrupted")) {
          sessionStorage.setItem("archive-reader-worker-interrupted", "yes")
          throw new Error("Archive reader worker interrupted")
        }
        Reflect.apply(post, this, [message, ...args])
      }
    })
    const attachBackupProgress = await captureHistoryBackupProgress(editor, testInfo)
    await page.goto("/")
    await addLead(page, "Peer archive")
    await page.getByRole("button", { name: "Open Peer archive — Engineer", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview" })
    await detail.getByRole("button", { name: "Edit", exact: true }).click()
    const edit = page.getByRole("dialog", { name: "Edit item" })
    await edit.getByLabel("Role *").fill("After archive")
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    const preArchive = await page.evaluate(async () => {
      const state = (await import("/src/test/stateFixture.ts")).useTincanban()
      return [...await state.readWorkspaceBytes(state.activeWorkspace.id)]
    })

    const settings = await openSettingsFromSync(page, "Workspace")
    const maintenance = settings.getByRole("region", { name: "Workspace history" })
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
        const job = message as { kind?: string; storage?: MessagePort }
        if (job?.kind === "archive" && job.storage instanceof MessagePort) {
          const attempts = Number(sessionStorage.getItem("history-archive-worker-attempts") ?? 0) + 1
          sessionStorage.setItem("history-archive-worker-attempts", String(attempts))
          Worker.prototype.postMessage = post
          throw new Error("Cannot start archive activation worker")
        }
        Reflect.apply(post, this, [message, ...args])
      }
    })
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    await expect(maintenance.getByRole("alert")).toContainText("Cannot start archive activation worker")
    expect(await page.evaluate(async () => {
      const { defaultStorage } = await import("/src/storage.ts")
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      return defaultStorage.readWorkspaceBaselineId(useTincanban().activeWorkspace.id)
    })).toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem("history-archive-worker-attempts"))).toBe("1")
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    const success = maintenance.getByRole("status").filter({ hasText: "Older history archived" })
    await expect(success.or(maintenance.getByRole("alert"))).toBeVisible({ timeout: 45_000 })
    await expect(success).toBeVisible()
    await test.step("Reopen the compact document without rechecking the native proof in the window", async () => {
      const restored = await page.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const { defaultStorage } = await import("/src/storage.ts")
        const id = useTincanban().activeWorkspace.id
        const baseline = await defaultStorage.readWorkspaceBaselineId(id)
        defaultStorage.invalidateWorkspaceCache(id)
        const storage = defaultStorage as unknown as { ensureReceivedHistory(): Promise<void> }
        const original = storage.ensureReceivedHistory
        storage.ensureReceivedHistory = async () => { throw new Error("Window opened the native received basis") }
        try {
          const { readFixtureWorkspace } = await import("/e2e/support/nativeDocument.ts")
          const loaded = await readFixtureWorkspace(id)
          if (!loaded) throw new Error("Missing compact workspace")
          return { sameBaseline: await defaultStorage.readWorkspaceBaselineId(loaded.doc.id) === baseline && !!baseline, sameBoard: loaded.doc.id === id }
        } finally { storage.ensureReceivedHistory = original }
      })
      expect(restored).toEqual({ sameBaseline: true, sameBoard: true })
    })
    await test.step("Retry archived Rusty cursor validation after the document worker stops", async () => {
      const result = await page.evaluate(async snapshot => {
        const state = (await import("/src/test/stateFixture.ts")).useTincanban()
        const { isArchivedOlderStorageSnapshot, isArchivedStorageDelta, isArchivedStorageSnapshot } =
          await import("/src/sync/archivedSnapshotCoverage.ts")
        const workspaceId = state.activeWorkspace.id
        const personId = state.getCurrentProfile()!.identity.personId
        const bytes = Uint8Array.from(snapshot)
        const original = Worker.prototype.postMessage
        let workerCalls = 0
        Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
          if ((message as { request?: { kind?: string } })?.request?.kind === "archived-storage-coverage") {
            workerCalls++
            if (workerCalls === 1) throw new Error("Cannot send archive coverage job")
          }
          Reflect.apply(original, this, [message, ...args])
        }
        try {
          const check = () => isArchivedStorageSnapshot(workspaceId, personId, bytes, () => {})
          const first = await check().then(() => null, (error: Error) => error.message)
          const retry = await check()
          const snapshotCalls = workerCalls
          const unknownDelta = await isArchivedStorageDelta(workspaceId, personId, ["f".repeat(64)], () => {})
          const old = await isArchivedOlderStorageSnapshot(workspaceId, personId, bytes, 0, () => {})
          const newer = await isArchivedOlderStorageSnapshot(workspaceId, personId, bytes, Number.MAX_SAFE_INTEGER, () => {})
          return { first, retry, snapshotCalls, unknownDelta, old, newer }
        } finally { Worker.prototype.postMessage = original }
      }, preArchive)
      expect(result).toEqual({ first: expect.stringContaining("Cannot send archive coverage job"), retry: true,
        snapshotCalls: 2, unknownDelta: false, old: true, newer: false })
    })
    await settings.getByRole("button", { name: /^(Dismiss|Close)$/, exact: true }).first().click()

    await pairWorkspace(page, editor)
    await editor.getByRole("button", { name: "Open Peer archive — After archive", exact: true }).click()
    expect(await editor.evaluate(() => ["peer-history-receive-worker", "peer-history-preflight-worker", "peer-history-activate-worker"]
      .map(key => sessionStorage.getItem(key)))).toEqual(["used", "used", "used"])
    await test.step("Retry the saved peer archive after the activation worker stops", async () => {
      const replay = await editor.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const { workspacePeerHistoryRecoverySources } = await import("/src/sync/workspacePeerHistoryRecoverySources.ts")
        const { defaultStorage } = await import("/src/storage.ts")
        const { toBase64Url, sha256Base64Url } = await import("/src/domain/identity.ts")
        const { receivePeerHistoryInWorker } = await import("/src/sync/workspaceDocumentWorkerClient.ts")
        const state = useTincanban(), workspaceId = state.activeWorkspace.id
        const personId = state.getCurrentProfile()!.identity.personId
        const active = await defaultStorage.readWorkspaceBaselineId(workspaceId)
        const guard = () => {}
        const source = (await workspacePeerHistoryRecoverySources(personId, workspaceId, guard))
          .find(value => value.baselineId === active)!
        const baselineDocument = source.row.document
        const descriptor = { version: 1 as const, sourceKind: "authenticated-peer-plaintext" as const,
          baselineId: source.baselineId, signedJson: toBase64Url(source.signedJson), documentLength: baselineDocument.length,
          documentDigest: await sha256Base64Url(baselineDocument) }
        const receive = () => receivePeerHistoryInWorker({ workspaceId, personId, descriptor, baselineDocument }, {
          ensureCurrent: guard, readBaseline: async () => undefined, readDocument: async () => baselineDocument,
          read: async (id, binding) => (await source.read(id, binding))!,
        }, guard)
        const first = await receive()
        const original = Worker.prototype.postMessage
        Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
          if ((message as { request?: { kind?: string } }).request?.kind === "peer-history-activate") {
            throw new Error("Peer archive activation worker interrupted")
          }
          Reflect.apply(original, this, [message, ...args])
        }
        let failure = ""
        try { await first.activate(workspaceId) }
        catch (error) { failure = String(error) }
        finally { Worker.prototype.postMessage = original; first.free() }
        const unchanged = await defaultStorage.readWorkspaceBaselineId(workspaceId) === active
        const retry = await receive()
        try {
          await retry.activate(workspaceId)
          return { failure, unchanged, active: await defaultStorage.readWorkspaceBaselineId(workspaceId), expected: active }
        } finally { retry.free() }
      })
      expect(replay.failure).toContain("Peer archive activation worker interrupted")
      expect(replay.unchanged).toBe(true)
      expect(replay.expected).toBeTruthy()
      expect(replay.active).toBe(replay.expected)
    })
    const editorDetail = editor.getByRole("dialog", { name: "Item overview" })
    await editorDetail.getByRole("tab", { name: "History", exact: true }).click()
    const history = editorDetail.getByRole("region", { name: "Item history", exact: true })
    await history.getByRole("button", { name: "Load earlier history", exact: true }).click()
    const earlier = history.locator(".item-history-entry").filter({ hasText: "Create item" })
    await expect(history.getByRole("alert").filter({ hasText: "Archive reader worker interrupted" })).toBeVisible()
    await expect(earlier).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Open Peer archive — After archive", exact: true })).toBeVisible()
    await history.getByRole("button", { name: "Retry earlier history", exact: true }).click()
    await earlier.getByRole("button", { name: "Restore this version", exact: true }).click({ timeout: 30_000 })
    await expect(history.getByText("Version restored", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Open Peer archive — Engineer", exact: true })).toBeVisible()

    await test.step("Export and verify an editor backup containing the retained peer history", async () => {
      const backupSettings = await openSettingsFromSync(editor, "Identity")
      const backups = backupSettings.getByRole("region", { name: "Private workspace recovery" })
      const backup = await downloadPrivateWorkspaceRecovery(editor, backups)
        .catch(async error => { await attachBackupProgress(); throw error })
      const file = (await backup.path())!
      const words = await backups.getByLabel("Recovery words", { exact: true }).inputValue()
      await backups.locator('input[type="file"]').setInputFiles(file)
      await backups.getByLabel("Recovery words to inspect").fill(words)
      await backups.getByRole("button", { name: "Inspect recovery file", exact: true }).click()
      await expect(backups.getByText("Coverage: Complete backup", { exact: true })).toBeVisible({ timeout: 30_000 })
    })
  } finally { await editorContext.close() }
})

test("Given a compacted shared board, when its editor removes it offline, then deliver pending changes from its original history basis before cleaning the hidden copy", async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const ownerContext = await newRelayContext(browser), editorContext = await newRelayContext(browser)
  const owner = await ownerContext.newPage(), editor = await editorContext.newPage()
  let rusty: Awaited<ReturnType<typeof startRustyService>> | undefined
  let workspaceId = ""
  try {
    await owner.goto(baseURL!)
    await createJobSearchWorkspace(owner, "Cold history source")
    workspaceId = await owner.evaluate(async () => (await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id)
    const trustedOwner = await owner.evaluate(async () => {
      const profile = await (await import("/src/domain/identity.ts")).bootstrapIdentity()
      return { identity: profile.identity, allowedControllerDeviceIds: [profile.device.deviceId] }
    })
    rusty = await startRustyService(trustedOwner, baseURL!)
    await approveRustyForFixture(owner, rusty.origin)

    const add = owner.getByRole("region", { name: "Lead" }).getByRole("button", { name: "Add lead to Lead" })
    await add.click()
    const form = owner.getByRole("dialog", { name: "Add item" })
    await form.getByLabel("Company *").fill("History Archive Company")
    await form.getByLabel("Role *").fill("Before archive")
    await form.getByRole("button", { name: "Create item", exact: true }).click()
    const ownerDetail = owner.getByRole("dialog", { name: "Item overview" })
    if (!await ownerDetail.isVisible()) await owner.getByRole("button", { name: "Open History Archive Company — Before archive", exact: true }).click()
    await ownerDetail.getByRole("button", { name: "Edit", exact: true }).click()
    const edit = owner.getByRole("dialog", { name: "Edit item" })
    await edit.getByLabel("Role *").fill("After archive")
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await ownerDetail.getByRole("button", { name: "Close detail", exact: true }).click()

    await owner.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerSync = owner.getByRole("dialog", { name: /^(Device sync|Settings)$/ })

    const rustyPanel = owner.getByRole("region", { name: "Rusty", exact: true })
    await rustyPanel.getByLabel("Address", { exact: true }).fill(rusty.origin)
    await rustyPanel.getByRole("button", { name: "Add Rusty", exact: true }).click()
    await expect(rustyPanel.locator(":scope > .rusty-connections").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
    await openSettingsFromSync(owner, "Workspace")
    const maintenance = ownerSync.getByRole("region", { name: "Workspace history" })
    const archiveError = maintenance.getByRole("alert")
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" })
      .or(archiveError)).toBeVisible({ timeout: 60_000 })
    expect(await archiveError.allTextContents()).toEqual([])
    await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" })).toContainText("Older history archived")


    await ownerSync.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    await owner.getByRole("button", { name: "Sync", exact: true }).click()
    const invite = owner.getByRole("dialog", { name: "Device sync" })
    await invite.getByRole("button", { name: "Add someone", exact: true }).click()
    await invite.getByRole("button", { name: "Generate link", exact: true }).click()
    await editor.route("**/src/sync/workspaceRustyAccess.ts*", async route => {
      const response = await route.fetch()
      await route.fulfill({ response, body: `${await response.text()}\n;receiveBoardStorageAccess = async function() {}\n` })
    })
    await editor.goto(await invite.getByLabel("Pairing link").inputValue())
    const join = editor.getByRole("dialog", { name: "Device sync" })
    await join.getByRole("button", { name: "Accept and join", exact: true }).click()
    await invite.getByLabel("Participant role").selectOption("editor")
    await invite.getByRole("button", { name: "Approve access", exact: true }).click()
    await expect(join.getByText(/Connected to/)).toBeVisible({ timeout: 30_000 })
    await join.getByRole("button", { name: "Close", exact: true }).click()
    await invite.getByRole("button", { name: "Close", exact: true }).click()
    await expect(editor.getByLabel("Workspace role: editor")).toBeVisible()
    await ownerContext.setOffline(true)
    await owner.evaluate(() => window.dispatchEvent(new Event("offline")))
    await addJobSearchLead(editor, "Final archived editor change")
    await editorContext.setOffline(true)
    await editor.evaluate(() => window.dispatchEvent(new Event("offline")))
    await editor.getByRole("button", { name: "Sync", exact: true }).click()
    await join.getByRole("button", { name: "Leave mesh", exact: true }).click()
    await join.getByLabel("Keep a read-only copy on this device").uncheck()
    await join.getByRole("button", { name: "Leave mesh and remove copy", exact: true }).click()
    await expect(join).toHaveCount(0)
    await expect(editor.locator(".workspace-item").filter({ hasText: "Cold history source" })).toHaveCount(0)
    await editorContext.setOffline(false)
    await editor.reload()
    await expect(editor.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled()
    expect(await editor.evaluate(async id => Boolean(await (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(id)), workspaceId)).toBe(true)
    await ownerContext.setOffline(false)
    await owner.reload()
    await expect(owner.getByRole("button", { name: "Open Final archived editor change — Engineer", exact: true })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => editor.evaluate(async id => Boolean(await (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(id)),
      workspaceId), { timeout: 30_000 }).toBe(false)
  } catch (error) {
    {
      for (const [label, page] of [["owner", owner], ["editor", editor]] as const) {
        const diagnostics = await page.evaluate(async () => ({
          alerts: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent?.trim()),
          trace: (await import("/src/sync/meshTrace.ts")).meshTraceSnapshot(),
          pending: await (await import("/src/storageWorkspaceDeparture.ts")).listPendingWorkspaceDepartures(),
        })).catch(error => ({ error: String(error) }))
        console.error(`${label}-departure`, JSON.stringify(diagnostics))
        await test.info().attach(`${label}-departure`, { body: JSON.stringify(diagnostics), contentType: "application/json" })
      }
    }
    throw error
  } finally {
    await editorContext.close()
    await ownerContext.close()
    await rusty?.close()
  }
})
