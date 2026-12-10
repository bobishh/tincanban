import { expect, test } from "./support/coverage"
import { moveFirst, populatedBoard } from "./support/detailedBoard"
import type { Page } from "@playwright/test"

async function savedJournal(page: Page) {
  return page.evaluate(async () => {
    const id = (await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id
    const { openWorkspaceJournal, requestResult, transactionDone } = await import("/src/storageJournal.ts")
    const db = await openWorkspaceJournal()
    const read = db.transaction(["revisions", "receipts"])
    const done = transactionDone(read)
    const [row, receiptCount] = await Promise.all([
      requestResult(read.objectStore("revisions").get(id)),
      requestResult(read.objectStore("receipts").index("workspaceId").count(id)),
    ])
    await done
    if (!row?.workspaceEngine) throw new Error("The test workspace has no engine checkpoint")
    return { receiptCount, revision: row.revision as string }
  })
}

test("Given a detailed board, two enrolled certificates and ten idle minutes, when Lead and Applied alternate repeatedly, then every transition persists without history replay or renewed access serialization", async ({ page }, info) => {
  test.setTimeout(120_000)
  await populatedBoard(page, true)
  await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const identity = await import("/src/domain/identity.ts")
    const proofs = await import("/src/domain/proofs.ts")
    const profile = app.getCurrentProfile()!
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair
    const key = identity.toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))
    const second = await proofs.createDelegatedCertificate(profile.privateKeys.devicePrivateKey, profile.device.deviceId,
      profile.identity.personId, await identity.publicKeyId(key), key, await proofs.certHashDefault(profile.certificate))
    const certificates = [profile.certificate, second].sort((a, b) => b.signature.localeCompare(a.signature))
    proofs.defaultProofStore.listCertificates = async () => certificates
    await app.reclassifyWorkspace(app.activeWorkspace.id)
    await (await import("/src/sync/changeAuthorization.ts")).workspaceRole(app.getActiveDoc()!, profile)
    ;(await import("/src/sync/meshTrace.ts")).clearMeshTrace()
  })
  const idleAccess = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { workspaceRole } = await import("/src/sync/changeAuthorization.ts")
    const now = Date.now, send = Worker.prototype.postMessage
    let requests = 0
    Worker.prototype.postMessage = function(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
      if (message && typeof message === "object" && "kind" in message && message.kind === "access") requests++
      Reflect.apply(send, this, [message, options])
    }
    Date.now = () => now() + 600_000
    try { return { role: await workspaceRole(app.getActiveDoc()!, app.getCurrentProfile()!), requests } }
    finally { Date.now = now; Worker.prototype.postMessage = send }
  })
  expect(idleAccess).toEqual({ role: "owner", requests: 0 })
  let saved = await savedJournal(page)
  const timings: Array<{ stage: string; elapsedMs: number }> = []
  for (const stage of ["Applied", "Lead", "Applied", "Lead", "Applied", "Lead"]) {
    const start = performance.now()
    await moveFirst(page, stage)
    await expect(page.getByRole("region", { name: stage, exact: true }).getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible()
    await expect(page.getByRole("status").filter({ hasText: "Move failed" })).toHaveCount(0)
    timings.push({ stage, elapsedMs: Math.round(performance.now() - start) })
    await expect.poll(async () => (await savedJournal(page)).receiptCount, { timeout: 15_000 }).toBe(saved.receiptCount + 1)
    const next = await savedJournal(page)
    expect(next.revision).not.toBe(saved.revision)
    saved = next
  }
  const historyReplays = await page.evaluate(async () => (await import("/src/sync/meshTrace.ts")).meshTraceSnapshot()
    .filter(event => event.event === "workspace.admission.started"))
  expect(historyReplays).toEqual([])
  await info.attach("repeated-save-timings", { body: JSON.stringify(timings), contentType: "application/json" })
  await page.reload()
  await expect(page.getByRole("region", { name: "Lead", exact: true }).getByRole("button", { name: "Open Performance card 0", exact: true })).toBeVisible({ timeout: 30_000 })
  const coldReplays = await page.evaluate(async () => (await import("/src/sync/meshTrace.ts")).meshTraceSnapshot()
    .filter(event => event.event === "workspace.admission.started"))
  expect(coldReplays).toEqual([])
})
