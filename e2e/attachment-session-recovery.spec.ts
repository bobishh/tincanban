import { openSettingsFromSync } from "./support/settingsNavigation"
import { chooseAttachment } from "./support/attachmentPicker"
import { checkpointReads, traceCheckpointReads } from "./support/checkpointReads"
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
  await traceCheckpointReads(guest)
  await guest.route("**/mesh-workspace/src/browserRuntime.ts*", async route => {
    const response = await route.fetch()
    const source = await response.text()
    const rangeReader = source.indexOf("async *readPeerBlobRange")
    const opening = /\bstream = await connection\.openStream\(\);?/
    const reader = source.slice(rangeReader)
    if (rangeReader < 0 || !opening.test(reader)) throw new Error("Workspace runtime has no attachment stream to instrument")
    const instrumented = source.slice(0, rangeReader) + reader.replace(opening, match => `${match}
      {
        const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
        if (gate?.armed && descriptor.name === "${attachmentName}") {
          if (gate.started) {
            if (connection !== gate.firstConnection) gate.reconnected = true
          } else {
            gate.started = true
            gate.firstConnection = connection
            gate.closeConnection = () => connection.close()
            const original = stream
            stream = {
              ...original,
              readSome: async (...args) => {
                if (!gate.held) {
                  gate.held = true
                  await gate.releaseResponse
                }
                try { return await original.readSome(...args) }
                catch (error) {
                  (gate.failures ??= []).push({ message: String(error) })
                  throw error
                }
              },
              reset: async (...args) => {
                try { return await original.reset?.(...args) }
                finally { gate.resets += 1 }
              },
            }
          }
        }
      }`).replace(/catch \(error\) \{\s*await ensureCallerCurrent\(\);?/, `catch (error) {
        const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
        if (gate?.armed && descriptor.name === "${attachmentName}") {
          (gate.failures ??= []).push({ name: "transfer", message: String(error) })
        }
        try { await ensureCallerCurrent() }
        catch (cause) {
          if (gate?.armed && descriptor.name === "${attachmentName}") {
            (gate.failures ??= []).push({ name: "authority", message: String(cause) })
          }
          throw cause
        }`)
    await route.fulfill({ response, body: instrumented })
  })

  try {
    await pairWorkspace(page, guest)
    await guest.getByRole("button", { name: "Open Attachment recovery — Engineer" }).click()
    await guest.getByRole("dialog", { name: "Item overview" }).getByRole("tab", { name: "Materials", exact: true }).click()
    const remoteAttachment = guest.getByRole("group", { name: attachmentTitle })
    const expectedPreview = fileBytes.subarray(0, 32 * 1024).toString("utf8")
    const before = await checkpointReads(guest)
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
    const publishedBytes = await guest.evaluate(async blobId => {
      const root = await navigator.storage.getDirectory()
      try {
        const cache = await root.getDirectoryHandle("mesh-blob-cache")
        const file = await cache.getFileHandle(`mesh-blob-${blobId.slice(7)}`)
        return (await file.getFile()).size
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotFoundError") return 0
        throw error
      }
    }, descriptor.blobId)
    expect(publishedBytes).toBe(0)

    await guest.evaluate(async () => {
      const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
      if (!gate.closeConnection) throw new Error("The real stream connection was not captured")
      await gate.closeConnection()
      gate.release()
    })
    await expect.poll(() => guest.evaluate(() => window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__?.resets)).toBeGreaterThan(0)
    await expect.poll(() => guest.evaluate(() => {
      const gate = window.__TINCANBAN_ATTACHMENT_RECOVERY_GATE__
      return gate?.reconnected ? true : gate?.failures ?? []
    })).toBe(true)
    await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })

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
    expect((await checkpointReads(guest)).replays).toEqual(before.replays)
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
    // With a configured mirror, coverage must precede activation of the next baseline.
    const readBaseline = () => source.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      return (await import("/e2e/support/nativeDocument.ts")).readFixtureBaseline(useTincanban().activeWorkspace.id)
    })
    const firstBaseline = await readBaseline()
    expect(firstBaseline).toBeTruthy()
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
      await expect(maintenance.getByRole("button", { name: "Archiving history…" })).toBeDisabled()
      expect(await readBaseline()).toBe(firstBaseline)
    } finally {
      releaseSync()
      await source.unroute(requests)
    }
    await expect(maintenance.getByRole("status").filter({ hasText: "Older history archived" }).or(maintenance.getByRole("alert")))
      .toBeVisible({ timeout: 60_000 })
    await expect(maintenance.getByRole("alert"), (await maintenance.getByRole("alert").allTextContents()).join(" ")).toHaveCount(0)
    await host.getByRole("button", { name: /^(Close|Dismiss)$/, exact: true }).click()
    const nextBaseline = await readBaseline()
    expect(nextBaseline).toBeTruthy()
    expect(nextBaseline).not.toBe(firstBaseline)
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
    await test.step("Keep the active peer baseline only in the checkpoint", async () => {
      const restored = await phone.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const { openWorkspaceJournal, readWorkspaceEngineCheckpoint, requestResult, transactionDone } = await import("/src/storageJournal.ts")
        const workspaceId = useTincanban().activeWorkspace.id
        const baseline = await (await import("/e2e/support/nativeDocument.ts")).readFixtureBaseline(workspaceId)
        const checkpoint = await readWorkspaceEngineCheckpoint(workspaceId)
        const tx = (await openWorkspaceJournal()).transaction("receivedBaselines")
        const done = transactionDone(tx)
        const rows = await requestResult(tx.objectStore("receivedBaselines").index("workspaceId").getAll(workspaceId)) as Array<{ baselineId?: string }>
        await done
        return { baseline, hasCheckpoint: !!checkpoint, duplicates: rows.filter(row => row.baselineId === baseline).length }
      })
      expect(restored).toMatchObject({ baseline: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), hasCheckpoint: true, duplicates: 0 })
    })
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
        const job = (message as { request?: { kind?: string; action?: string } }).request
        if (job?.kind === "workspace-engine" && job.action && JSON.parse(job.action).type === "listArchivedEntityChanges" &&
            !sessionStorage.getItem("archive-reader-worker-interrupted")) {
          sessionStorage.setItem("archive-reader-worker-interrupted", "yes")
          throw new Error("Archive reader worker interrupted")
        }
        Reflect.apply(post, this, [message, ...args])
      }
    })
    const attachBackupProgress = await captureHistoryBackupProgress(editor, testInfo)
    // Activation is now committed by the host after the worker returns its
    // verified projection. Lose the response only after IndexedDB commits.
    await page.route("**/src/runtime/workspaceHistoryCompaction.ts*", async route => {
      const response = await route.fetch()
      const source = await response.text()
      const marker = "return activated;"
      expect(source).toContain(marker)
      await route.fulfill({ response, body: source.replace(marker, `
        if (!sessionStorage.getItem("archive-response-lost")) {
          sessionStorage.setItem("archive-response-lost", "yes")
          throw new Error("Archive reply lost after commit")
        }
        ${marker}`) })
    })
    await page.goto("/")
    await addLead(page, "Peer archive")
    await page.getByRole("button", { name: "Open Peer archive — Engineer", exact: true }).click()
    const detail = page.getByRole("dialog", { name: "Item overview" })
    await detail.getByRole("button", { name: "Edit", exact: true }).click()
    const edit = page.getByRole("dialog", { name: "Edit item" })
    await edit.getByLabel("Role *").fill("After archive")
    await edit.getByRole("button", { name: "Save changes", exact: true }).click()
    await detail.getByRole("button", { name: "Close detail", exact: true }).click()
    const settings = await openSettingsFromSync(page, "Workspace")
    const maintenance = settings.getByRole("region", { name: "Workspace history" })
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
        const job = (message as { request?: { kind?: string; action?: string } }).request
        if (job?.kind === "workspace-engine" && job.action && JSON.parse(job.action).type === "activateLocalArchive") {
          const attempts = Number(sessionStorage.getItem("history-archive-worker-attempts") ?? 0) + 1
          sessionStorage.setItem("history-archive-worker-attempts", String(attempts))
          if (attempts === 1) throw new Error("Cannot start archive activation worker")
        }
        Reflect.apply(post, this, [message, ...args])
      }
    })
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    await expect(maintenance.getByRole("alert")).toContainText("Cannot start archive activation worker")
    expect(await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      return (await import("/e2e/support/nativeDocument.ts")).readFixtureBaseline(useTincanban().activeWorkspace.id)
    })).toBeNull()
    expect(await page.evaluate(() => sessionStorage.getItem("history-archive-worker-attempts"))).toBe("1")
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    await expect(maintenance.getByRole("alert")).toContainText("Archive reply lost after commit")
    await maintenance.getByRole("button", { name: "Archive older history", exact: true }).click()
    const success = maintenance.getByRole("status").filter({ hasText: "Older history archived" })
    await expect(success.or(maintenance.getByRole("alert"))).toBeVisible({ timeout: 45_000 })
    await expect(success).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem("history-archive-worker-attempts"))).toBe("2")
    await test.step("Reopen the workspace from its saved compact projection", async () => {
      const readProjection = () => page.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const { defaultStorage } = await import("/src/storage.ts")
        const id = useTincanban().activeWorkspace.id
        return { id, baseline: await (await import("/e2e/support/nativeDocument.ts")).readFixtureBaseline(id),
          projection: await defaultStorage.readAdmittedEditorState(id) }
      })
      const saved = await readProjection()
      expect(saved.baseline).toBeTruthy()
      expect(saved.projection.current).toBe(true)
      await page.reload()
      await expect(page.getByRole("button", { name: "Open Peer archive — After archive", exact: true })).toBeVisible({ timeout: 30_000 })
      expect(await readProjection()).toEqual(saved)
    })

    const activeBaseline = (tab: Page) => tab.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      return (await import("/e2e/support/nativeDocument.ts")).readFixtureBaseline(useTincanban().activeWorkspace.id)
    })
    const baseline = await activeBaseline(page)
    expect(baseline).toBeTruthy()
    await pairWorkspace(page, editor)
    await expect.poll(() => activeBaseline(editor)).toBe(baseline)
    await editor.getByRole("button", { name: "Open Peer archive — After archive", exact: true }).click()
    const editorDetail = editor.getByRole("dialog", { name: "Item overview" })
    await editorDetail.getByRole("tab", { name: "History", exact: true }).click()
    const history = editorDetail.getByRole("region", { name: "Item history", exact: true })
    await history.getByRole("button", { name: "Load earlier history", exact: true }).click()
    const earlier = history.locator(".item-history-entry").filter({ hasText: "Create item" })
    await expect(history.getByRole("alert").filter({ hasText: "Archive reader worker interrupted" })).toBeVisible()
    await expect(earlier).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Open Peer archive — After archive", exact: true })).toBeVisible()
    // Closing the pairing dialogs hands the connection to durable sync.
    // Earlier history needs a currently connected peer in both browsers.
    await Promise.all([page, editor].map(tab => expect(tab.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })))
    await history.getByRole("button", { name: "Retry earlier history", exact: true }).click()
    const retryError = history.getByRole("alert")
    await expect(earlier.or(retryError)).toBeVisible({ timeout: 30_000 })
    expect(await retryError.allTextContents()).toEqual([])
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
    await editor.route("**/src/app/rusty/workspaceRustyAccess.ts*", async route => {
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
        const diagnostics = await page.evaluate(async id => {
          const { readWorkspaceRevisionRecord } = await import("/src/storageJournal.ts")
          const { evaluateWorkspaceCheckpointInWorker } = await import("/src/runtime/workspaceEnginePolicy.ts")
          const row = await readWorkspaceRevisionRecord(id)
          const checkpoint = row?.workspaceEngine
          const departure = checkpoint && await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null,
            checkpoint.bytes, { type: "inspectDeparture" })
          return {
            alerts: [...document.querySelectorAll('[role="alert"]')].map(element => element.textContent?.trim()),
            trace: (await import("/src/diagnostics/meshTrace.ts")).meshTraceSnapshot(),
            departure: departure?.departure?.state, recoveryPending: row?.recoveryPending,
          }
        }, workspaceId).catch(error => ({ error: String(error) }))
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
