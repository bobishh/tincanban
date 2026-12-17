import { expect, test, type Page } from "./support/coverage"
import { ensureJobSearchWorkspace } from "./support/workspaces"

async function deviceId(page: Page) {
  const saved = await page.evaluate(async () => (await import("/src/localDb.ts")).readLocal("tincanban.local_profile.v1"))
  if (!saved) throw new Error("Identity profile unavailable")
  return (JSON.parse(saved) as { device: { deviceId: string } }).device.deviceId
}

async function hasDeviceRevocation(page: Page, device: string) {
  return page.evaluate(async targetDevice => {
    const [{ useTincanban }, { readWorkspaceRevisionRecord }, { evaluateWorkspaceCheckpointInWorker }] = await Promise.all([
      import("/src/state.ts"), import("/src/storageJournal.ts"), import("/src/runtime/workspaceEnginePolicy.ts"),
    ])
    const revision = await readWorkspaceRevisionRecord(useTincanban().activeWorkspace.id)
    if (!revision?.workspaceEngine || revision.recoveryPending) return false
    const result = await evaluateWorkspaceCheckpointInWorker(revision.workspaceEngine.configuration, null, revision.workspaceEngine.bytes,
      { type: "inspectAuthority" }) as { authority?: { deviceRevocations?: Array<{ record?: { payload?: { deviceId?: string } } }> } }
    return result.authority?.deviceRevocations?.some(item => item.record?.payload?.deviceId === targetDevice) ?? false
  }, device)
}

async function attachWorkspaceReceiptState(name: string, page: Page, expectedDevice: string) {
  if (page.isClosed()) return
  const state = await page.evaluate(async targetDevice => {
    const [{ useTincanban }, { readWorkspaceRevisionRecord }, { evaluateWorkspaceCheckpointInWorker }, { peerStore }, { meshTraceSnapshot }] = await Promise.all([
      import("/src/state.ts"), import("/src/storageJournal.ts"), import("/src/runtime/workspaceEnginePolicy.ts"), import("/src/app/peer/peerStore.ts"), import("/src/diagnostics/meshTrace.ts"),
    ])
    const workspaceId = useTincanban().activeWorkspace.id
    const revision = await readWorkspaceRevisionRecord(workspaceId)
    const checkpoint = revision?.workspaceEngine
    if (!checkpoint) return { workspaceId, checkpoint: false }
    try {
      const proof = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectSamePersonProofs" })
      const inspection = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspect", metadataOnly: true }) as
        { peerEndpoints?: string[]; transferAllowed?: boolean }
      const authority = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectAuthority" }) as
        { authority?: { deviceRevocations?: Array<{ record?: { payload?: { deviceId?: string } } }> } }
      const peers = await peerStore.listPeers(workspaceId)
      const bindings = ((proof as { samePersonProofs?: Array<{ approval?: { payload?: {
        workspaceId?: string; personId?: string; donorDeviceId?: string; recipientDeviceId?: string; intentId?: string } } }> }).samePersonProofs ?? [])
        .map(item => ({ workspaceId: item.approval?.payload?.workspaceId, personId: item.approval?.payload?.personId,
          donorDeviceId: item.approval?.payload?.donorDeviceId, recipientDeviceId: item.approval?.payload?.recipientDeviceId,
          intentId: item.approval?.payload?.intentId }))
      return { workspaceId, revision: revision.revision, pending: revision.recoveryPending,
        bindings, expectedDevice: targetDevice, targetRevoked: authority.authority?.deviceRevocations?.some(item => item.record?.payload?.deviceId === targetDevice),
        routeCount: inspection.peerEndpoints?.length ?? null, transferAllowed: inspection.transferAllowed,
        peers: peers.map(peer => ({ person: peer.personId, device: peer.deviceId, revoked: !!peer.revokedAt })), trace: meshTraceSnapshot() }
    } catch (error) { return { workspaceId, error: String(error), trace: meshTraceSnapshot() } }
  }, expectedDevice).catch(error => ({ error: String(error) }))
  await test.info().attach(`${name}-receipt-state`, { body: JSON.stringify(state), contentType: "application/json" })
}

test("Given a member enrolls another device, when the owner revokes it offline, then the signed workspace binding permits only that device's removal", async ({ page, browser }) => {
  test.setTimeout(180_000)
  const memberContext = await browser.newContext(), secondContext = await browser.newContext()
  const member = await memberContext.newPage(), second = await secondContext.newPage()
  let recipient = ""
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerDialog = page.getByRole("dialog", { name: "Device sync" })
    await ownerDialog.getByRole("button", { name: "Add someone" }).click()
    await ownerDialog.getByRole("button", { name: "Generate link" }).click()
    await member.goto(await ownerDialog.getByLabel("Pairing link").inputValue())
    const memberDialog = member.getByRole("dialog", { name: "Device sync" })
    await memberDialog.getByRole("button", { name: /^(Accept and join|Merge and join)$/ }).click()
    await ownerDialog.getByLabel("Participant role").selectOption("editor")
    await ownerDialog.getByRole("button", { name: "Approve access" }).click()
    await expect(memberDialog.getByText(/Connected to/)).toBeVisible({ timeout: 30_000 })
    await memberDialog.getByRole("button", { name: "Close", exact: true }).first().click()
    await ownerDialog.getByRole("button", { name: "Close", exact: true }).first().click()
    await expect(member.getByLabel("Workspace role: editor")).toBeVisible()

    await member.getByRole("button", { name: "Sync", exact: true }).click()
    await memberDialog.getByRole("button", { name: "Add my device", exact: true }).click()
    await second.goto(await memberDialog.getByLabel("Pairing link").inputValue())
    const secondDialog = second.getByRole("dialog", { name: "Device sync" })
    await secondDialog.getByRole("button", { name: "Add this device" }).waitFor({ state: "visible" })
    if (await secondDialog.getByRole("checkbox", { name: /Replace this device.s identity/ }).count()) await secondDialog.getByRole("checkbox", { name: /Replace this device.s identity/ }).check()
    await secondDialog.getByRole("button", { name: "Add this device" }).click()
    await memberDialog.getByRole("button", { name: "Approve device" }).click()
    await expect(secondDialog.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(memberDialog.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
    recipient = await deviceId(second)
    await secondContext.setOffline(true)
    await second.evaluate(() => window.dispatchEvent(new Event("offline")))
    await memberDialog.getByRole("button", { name: "Close", exact: true }).first().click()

    await expect.poll(async () => {
      await page.getByRole("button", { name: "Sync", exact: true }).click()
      const row = ownerDialog.locator(".access-device").filter({ hasText: recipient })
      const found = await row.count()
      if (!found) await ownerDialog.getByRole("button", { name: "Close", exact: true }).first().click()
      return found
    }, { timeout: 45_000, intervals: [1000] }).toBe(1)
    const row = ownerDialog.locator(".access-device").filter({ hasText: recipient })
    const details = row.locator("xpath=ancestor::details[1]")
    if (await details.getAttribute("open") === null) await details.locator("summary").click()
    await expect(row).toContainText("Offline")
    await row.getByRole("button", { name: "Revoke browser access" }).click()
    const confirmation = page.getByRole("dialog", { name: "Confirm browser access revocation" })
    await expect(confirmation.getByRole("button", { name: "Confirm revocation" })).toBeEnabled()
    await confirmation.getByRole("button", { name: "Confirm revocation" }).click()
    await expect(confirmation).toHaveCount(0)
    await expect(member.getByLabel("Workspace role: editor")).toBeVisible()
    await secondContext.setOffline(false)
    await second.evaluate(() => window.dispatchEvent(new Event("online")))
    await expect.poll(() => hasDeviceRevocation(page, recipient), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => hasDeviceRevocation(member, recipient), { timeout: 45_000 }).toBe(true)
    await expect(second.getByLabel("Workspace role: editor")).toHaveCount(0, { timeout: 45_000 })
  } catch (error) {
    await attachWorkspaceReceiptState("owner", page, recipient)
    await attachWorkspaceReceiptState("member", member, recipient)
    await attachWorkspaceReceiptState("recipient", second, recipient)
    throw error
  } finally {
    await memberContext.close()
    await secondContext.close()
  }
})
