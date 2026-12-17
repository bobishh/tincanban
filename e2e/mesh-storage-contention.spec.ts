import { expect, test, type Page } from "./support/coverage"
import { writeFile } from "node:fs/promises"

async function createBoard(page: Page, index: number) {
  await page.getByRole("button", { name: "Open workspaces", exact: true }).click()
  await page.getByRole("button", { name: "New workspace", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Create workspace", exact: true })
  await dialog.getByLabel("Title", { exact: true }).fill(`Catalog load ${index}`)

  await dialog.getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.getByRole("heading", { name: `TINCANBAN // Catalog load ${index}`, exact: true })).toBeVisible()
}

test("Given three tabs sharing nine boards, when signed catalogs replay, then processing stays bounded and a checklist change remains visible", async ({ context, page }, testInfo) => {
  test.setTimeout(120_000)
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "TINCANBAN // Untitled", exact: true })).toBeVisible()
  for (let index = 1; index < 9; index += 1) await createBoard(page, index)
  await page.getByRole("button", { name: "Add item to To do", exact: true }).click()
  const form = page.getByRole("dialog", { name: "Item details", exact: true })
  await form.getByLabel("Title *", { exact: true }).fill("Catalog pressure checklist")
  await form.getByLabel("Body", { exact: true }).fill("- [ ] Propagate while catalogs replay")
  await form.getByRole("button", { name: "Save item", exact: true }).click()
  await expect(page.getByRole("checkbox")).toHaveCount(1)

  // Real signed member bundles, real Rust validation, real shared IndexedDB.
  // Synthetic identities prevent reading or copying any user's browser data.
  const catalogs = await page.evaluate(async () => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const { profileFromIdentitySeedForDevice } = await import("/vendor/meta-mesh/packages/mesh-identity/src/index.ts")
    const { createPeerAdvertisement, createWorkspaceGrant } = await import("/src/app/peer/meshRecords.ts")
    const { WorkspaceStorage } = await import("/src/storage.ts")
    const profile = await bootstrapIdentity()
    const workspaces = await new WorkspaceStorage().listWorkspaces()
    const members = await Promise.all(Array.from({ length: 7 }, (_, index) =>
      profileFromIdentitySeedForDevice(new Uint8Array(32).fill(index + 1), `Synthetic peer ${index}`,
        new Uint8Array(32).fill(index + 101))))
    const result = []
    for (const workspace of workspaces) {
      const peers = await Promise.all([profile, ...members].map(async (member, index) =>
        createPeerAdvertisement(member, workspace.id, (index + 1).toString(16).padStart(64, "0"), {
          ...(index ? { grant: await createWorkspaceGrant(profile, workspace.id, member.identity.personId, "editor") } : {}),
          ownerPublicKey: profile.identity.publicKey, ownerCertificates: [profile.certificate],
          instanceId: `synthetic-${index}`, userAgent: "mesh-keeper/benchmark",
        })))
      result.push({ workspaceId: workspace.id, catalog: peers })
    }
    return result
  })
  expect(catalogs).toHaveLength(9)
  const pages = [page, await context.newPage(), await context.newPage()]
  for (const sibling of pages.slice(1)) {
    await sibling.goto("/")
    await expect(sibling.getByRole("checkbox")).toHaveCount(1)
  }
  const replay = async () => Promise.all(pages.map(target => target.evaluate(async snapshots => {
    const { openBrowserWorkspaceEngine } = await import("/src/runtime/browserWorkspaceEngine.ts")
    const { readWorkspaceAdmission } = await import("/src/storageJournal.ts")
    const { workspacePeerCapabilities } = await import("/src/app/peer/meshRecords.ts")
    const profile = (await import("/src/state.ts")).useTincanban().getCurrentProfile()!
    const started = performance.now()
    const invalidations = await Promise.all(snapshots.map(async ({ workspaceId, catalog }) => {
      const before = await readWorkspaceAdmission(workspaceId)
      const runtime = await openBrowserWorkspaceEngine({ workspace: workspaceId, profile, genesisOwner: profile.identity.personId,
        assertActive() {}, notify() {}, handshake: () => undefined, connect: async () => { throw new Error("Unexpected route dial") } })
      if (!runtime || !before) throw new Error("Missing admitted workspace")
      for (const peer of catalog) {
        await runtime.dispatch({ type: "peerRoute", endpoint: peer.advertisement.payload.endpoint,
          handshake: { workspaceId, peer, capabilities: workspacePeerCapabilities } }, { project: false })
      }
      if ((await runtime.peerEndpoints()).length !== catalog.length - 1) throw new Error("Missing signed member routes")
      const after = await readWorkspaceAdmission(workspaceId)
      return before.authorityFingerprint !== after?.authorityFingerprint || before.admissionKey !== after.admissionKey
    }))
    return { elapsedMs: Math.round(performance.now() - started), policyInvalidations: invalidations.filter(Boolean).length }
  }, catalogs)))
  await replay() // Import and settle the generated security records.
  await replay() // Settle fingerprints after concurrent initial imports.
  const rounds = []
  for (let round = 0; round < 4; round += 1) {
    const measurements = await replay()
    rounds.push(measurements)
    expect(measurements.every(value => value.policyInvalidations === 0), JSON.stringify(measurements)).toBe(true)
    expect(measurements.every(value => value.elapsedMs < 12_000), JSON.stringify(measurements)).toBe(true)
  }
  const pending = replay()
  const started = Date.now()
  await page.getByRole("checkbox").check()
  await Promise.all(pages.slice(1).map(target => expect(target.getByRole("checkbox")).toBeChecked({ timeout: 3_000 })))
  const deliveryMs = Date.now() - started
  rounds.push(await pending)
  const report = testInfo.outputPath("shared-idb-catalog-benchmark.json")
  await writeFile(report, JSON.stringify({ tabs: 3, boards: 9, membersPerCatalog: 8,
    catalogBytes: catalogs.map(value => Buffer.byteLength(JSON.stringify(value.catalog))), rounds, deliveryMs }, null, 2))
  await testInfo.attach("shared-idb-catalog-benchmark.json", { path: report, contentType: "application/json" })
  await page.screenshot({ path: testInfo.outputPath("checklist-after-catalog-replay.png"), fullPage: true })
})
