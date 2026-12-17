import { expect, test } from "./support/coverage"
import { openSettingsFromSync } from "./support/settingsNavigation"

test("Given two open tabs, when both edit one workspace together, then both converge on both changes", async ({ page }) => {
  await page.goto("/")
  const second = await page.context().newPage()
  await second.goto("/")
  const edit = async (target: typeof page, id: string, title: string) => target.evaluate(async ({ id, title }) => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const tincanban = useTincanban()
    await tincanban.whenReady()
    const doc = tincanban.getActiveDoc()!
    const column = Object.values(doc.entities).find(entity => entity.kind === "column")!
    await tincanban.executeCommandAsync({ kind: "createItem", id, parentId: column.id, title })
  }, { id, title })

  try {
    await Promise.all([
      edit(page, crypto.randomUUID(), "Cross-tab A"),
      edit(second, crypto.randomUUID(), "Cross-tab B"),
    ])
    await expect.poll(async () => Promise.all([page, second].map(target => target.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const tincanban = useTincanban()
      await tincanban.whenReady()
      return Object.values(tincanban.getActiveDoc()!.entities)
        .map(entity => "title" in entity ? entity.title : "")
        .filter(title => title === "Cross-tab A" || title === "Cross-tab B")
        .sort()
    }))), { timeout: 15_000 }).toEqual([
      ["Cross-tab A", "Cross-tab B"],
      ["Cross-tab A", "Cross-tab B"],
    ])
  } finally {
    await second.close()
  }
})

test("Given independent tabs receive peer branches together, when both admissions finish, then reopened workspace keeps both", async ({ page }) => {
  await page.goto("/")
  const second = await page.context().newPage()
  await second.goto("/")
  try {
    for (const [index, target] of [page, second].entries()) {
      await target.evaluate(async title => {
        const { prepareIncomingItem } = await import("/e2e/support/causalPeer.ts")
        Object.assign(window, { deliverItem: await prepareIncomingItem(title) })
      }, index ? "Incoming B" : "Incoming A")
    }
    await Promise.all([
      ...[page, second].map(target => target.evaluate(() => (window as Window & { deliverItem(): Promise<void> }).deliverItem())),
      second.evaluate(async () => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        const tincanban = useTincanban()
        await tincanban.whenReady()
        const column = Object.values(tincanban.getActiveDoc()!.entities).find(entity => entity.kind === "column")!
        await tincanban.executeCommandAsync({ kind: "createItem", parentId: column.id, title: "Local alongside peers" })
      }),
    ])
    await second.reload()
    await expect.poll(() => second.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      await useTincanban().whenReady()
      return Object.values(useTincanban().getActiveDoc()!.entities).flatMap(entity => "title" in entity && ["Incoming A", "Incoming B", "Local alongside peers"].includes(entity.title) ? [entity.title] : []).sort()
    })).toEqual(["Incoming A", "Incoming B", "Local alongside peers"])
  } finally { await second.close() }
})

test("Given authorization write fails during admission, when transaction aborts, then document, UI and notifications remain unchanged", async ({ page }) => {
  await page.goto("/")
  const result = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { prepareIncomingItem, causalEvidence } = await import("/e2e/support/causalPeer.ts")
    const { readFixtureWorkspace } = await import("/e2e/support/nativeDocument.ts")
    const tincanban = useTincanban()
    const deliver = await prepareIncomingItem("Rejected peer item")
    const id = tincanban.activeWorkspace.id
    const beforeHeads = await tincanban.readWorkspaceHeads(id)
    const beforeProofs = (await causalEvidence(id)).authorizationEvidence
    let notifications = 0
    const unsubscribe = tincanban.subscribeLocalChanges(() => { notifications++ })
    let error = ""
    // The checkpoint contains the authorizations. Abort its put after the
    // projection put, in the same IndexedDB transaction.
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "revisions" && args[0].workspaceId === id && args[0].editorHeads.join() !== beforeHeads.join()) {
        throw new Error("authorization write failed")
      }
      return Reflect.apply(put, this, args)
    }
    try { await deliver() }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause) }
    finally { unsubscribe(); IDBObjectStore.prototype.put = put }
    const durableHeads = (await readFixtureWorkspace(id))!.heads
    const afterProofs = (await causalEvidence(id)).authorizationEvidence
    return { error, notifications, durableHeads, beforeHeads, uiHeads: await tincanban.readWorkspaceHeads(id), beforeProofs, afterProofs }
  })
  expect(result.error).toContain("authorization write failed")
  expect(result.notifications).toBe(0)
  expect(result.durableHeads).toEqual(result.beforeHeads)
  expect(result.uiHeads).toEqual(result.beforeHeads)
  expect(result.afterProofs).toEqual(result.beforeProofs)
})

test("Given a retained archived snapshot, when listing boards, then the catalog shows only workspace checkpoints and leaves the original bytes available", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled({ timeout: 20_000 })
  const result = await page.evaluate(async () => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { openWorkspaceJournal, readCommittedWorkspaceProjection, transactionDone } = await import("/src/storageJournal.ts")
    const id = crypto.randomUUID(), archivedAt = "2024-01-02T03:04:05.000Z"
    const db = await openWorkspaceJournal()
    const seed = db.transaction("snapshots", "readwrite")
    const seeded = transactionDone(seed)
    seed.objectStore("snapshots").put({ id, workspaceId: id, title: "Legacy archive", savedAt: archivedAt,
      archivedAt, heads: [], bytes: new Uint8Array(1024 * 1024) })
    await seeded
    const read = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === "snapshots" && key === id) throw new Error("Catalog read the full snapshot in the window")
      return read.call(this, key)
    }
    let listed: boolean
    try {
      const { available, archived } = await defaultStorage.listWorkspaceCatalog()
      listed = [...available, ...archived].some(board => board.id === id)
    } finally { IDBObjectStore.prototype.get = read }
    return { listed, retainedBytes: (await readCommittedWorkspaceProjection(id))?.bytes.length }
  })
  expect(result).toEqual({ listed: false, retainedBytes: 1024 * 1024 })
})

test("Given an admitted board, when archive preparation loses its worker, then preserve the revision and reuse the transition on retry", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByLabel("Workspace role: owner")).toBeVisible()
  const settings = await openSettingsFromSync(page, "Workspace")
  const maintenance = settings.getByRole("region", { name: "Workspace history" })
  const archive = maintenance.getByRole("button", { name: "Archive older history", exact: true })
  const revision = () => page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    return defaultStorage.readWorkspaceRevision(useTincanban().activeWorkspace.id)
  })
  const before = await revision()
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage
    const claims: string[] = []
    Object.assign(window, { claims })
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = (message as { request?: { kind: string; job: { kind: string; request: string } } }).request
      if (request?.kind === "history-archive" && request.job.kind === "prepare") {
        claims.push(JSON.parse(request.job.request).transitionId)
        if (claims.length === 1) {
          this.dispatchEvent(new ErrorEvent("error", { message: "History transition worker stopped" }))
          return
        }
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await archive.click()
  await expect(maintenance.getByRole("alert")).toContainText("History transition worker stopped")
  expect(await revision()).toBe(before)
  await archive.click()
  await expect(maintenance.getByRole("status")).toContainText("Older history archived")
  const claims = await page.evaluate(() => (window as Window & { claims: string[] }).claims)
  expect(claims).toEqual([expect.any(String), claims[0]])
  const after = await revision()
  expect(after).not.toBe(before)
  await page.reload()
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  expect(await revision()).toBe(after)
})
