import { expect, test } from "./support/coverage"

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
    const branches = await page.evaluate(async () => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { executeCommand } = await import("/src/domain/commands.ts")
      const { prepareLocalChangeAuthorizations, exportAuthorizationBundle } = await import("/src/sync/changeAuthorization.ts")
      const Automerge = await import("/@id/@automerge/automerge/slim")
      const tincanban = useTincanban()
      await tincanban.whenReady()
      const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(tincanban.activeWorkspace.id)
      const profile = tincanban.getCurrentProfile()!
      const column = Object.values(base.entities).find(entity => entity.kind === "column")!
      return Promise.all(["Incoming A", "Incoming B"].map(async title => {
        const result = await executeCommand(Automerge.clone(base), { kind: "createItem", parentId: column.id, title }, profile)
        if (!result.ok) throw new Error(result.error.message)
        const proofs = await prepareLocalChangeAuthorizations(result.value.newDoc, profile, [result.value.receipt.changeHash])
        const bundle = await exportAuthorizationBundle(Automerge.save(base), profile)
        return { id: base.id, bytes: Array.from(Automerge.save(result.value.newDoc)), authorization: { ...bundle, records: [...bundle.records, ...proofs] } }
      }))
    })
    await Promise.all([
      ...[page, second].map((target, index) => target.evaluate(async branch => {
        const { useTincanban } = await import("/src/test/stateFixture.ts")
        await useTincanban().whenReady()
        await useTincanban().mergeAuthorizedWorkspace(branch.id, new Uint8Array(branch.bytes), branch.authorization)
      }, branches[index]!)),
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
  await page.route(/\/src\/sync\/workspaceDocumentWorker\.ts\?worker_file/, async route => {
    const response = await route.fetch()
    await route.fulfill({ response, body: `
      let abortAuthorizationWrite = false
      self.addEventListener("message", event => {
        if (event.data.request?.kind === "incoming-workspace-commit") abortAuthorizationWrite = true
      })
      const storePut = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...args) {
        if (abortAuthorizationWrite && this.name === "authorizations") {
          abortAuthorizationWrite = false
          throw new Error("authorization write failed")
        }
        return storePut.apply(this, args)
      }
      ${await response.text()}
    ` })
  })
  await page.goto("/")
  const result = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { executeCommand } = await import("/src/domain/commands.ts")
    const { prepareLocalChangeAuthorizations, exportAuthorizationBundle, exportAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const Automerge = await import("/@id/@automerge/automerge/slim")
    const tincanban = useTincanban()
    await tincanban.whenReady()
    const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(tincanban.activeWorkspace.id)
    const profile = tincanban.getCurrentProfile()!
    const column = Object.values(base.entities).find(entity => entity.kind === "column")!
    const command = await executeCommand(Automerge.clone(base), { kind: "createItem", parentId: column.id, title: "Rejected peer item" }, profile)
    if (!command.ok) throw new Error(command.error.message)
    const incoming = await prepareLocalChangeAuthorizations(command.value.newDoc, profile, [command.value.receipt.changeHash])
    const bundle = await exportAuthorizationBundle(Automerge.save(base), profile)
    const beforeProofs = JSON.stringify(await exportAuthorizations(Automerge.save(base)))
    let notifications = 0
    const unsubscribe = tincanban.subscribeLocalChanges(() => { notifications++ })
    let error = ""
    try {
      await tincanban.mergeAuthorizedWorkspace(base.id, Automerge.save(command.value.newDoc), { ...bundle, records: [...bundle.records, ...incoming] })
    } catch (cause) { error = cause instanceof Error ? cause.message : String(cause) }
    finally { unsubscribe() }
    const durable = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(base.id)
    return { error, notifications, durableHeads: Automerge.getHeads(durable), beforeHeads: Automerge.getHeads(base), uiHeads: (await tincanban.readWorkspaceHeads(tincanban.activeWorkspace.id)), beforeProofs, afterProofs: JSON.stringify(await exportAuthorizations(Automerge.save(durable))) }
  })
  expect(result.error).toContain("authorization write failed")
  expect(result.notifications).toBe(0)
  expect(result.durableHeads).toEqual(result.beforeHeads)
  expect(result.uiHeads).toEqual(result.beforeHeads)
  expect(result.afterProofs).toEqual(result.beforeProofs)
})

test("Given a legacy archived snapshot without a delta frontier, when listing boards, then its archive status comes from the worker", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled({ timeout: 20_000 })
  const result = await page.evaluate(async () => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { openWorkspaceJournal, transactionDone } = await import("/src/storageJournal.ts")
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
    try {
      const { available, archived } = await defaultStorage.listWorkspaceCatalog()
      return { available: available.some(board => board.id === id), archive: archived.find(board => board.id === id) }
    } finally { IDBObjectStore.prototype.get = read }
  })
  expect(result).toMatchObject({ available: false, archive: { title: "Legacy archive", archivedAt: "2024-01-02T03:04:05.000Z" } })
})

test("Given an older snapshot with proof records, when opening it and editing, then reopening preserves original proofs and catalog", async ({ page }) => {
  await page.goto("/")
  const result = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { WorkspaceStorage } = await import("/src/storage.ts")
    const { createWorkspaceDoc } = await import("/src/test/boardFixture.ts")
    const { prepareLocalChangeAuthorizations, exportAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const { recordGenesisAuthority } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const tincanban = useTincanban()
    await tincanban.whenReady()
    const profile = tincanban.getCurrentProfile()!
    const { initializeWasm } = A
    const { default: wasmUrl } = await import("/@id/@automerge/automerge/automerge.wasm?url")
    await initializeWasm(wasmUrl)
    const doc = A.from(createWorkspaceDoc(crypto.randomUUID(), "Current journal", profile.identity.personId, "blank"))
    await recordGenesisAuthority(doc, profile)
    const hashes = A.getAllChanges(doc).map(change => A.decodeChange(change).hash)
    const proofs = await prepareLocalChangeAuthorizations(doc, profile, hashes)
    const storage = new WorkspaceStorage()
    await storage.withWorkspaceTransaction(doc.id, transaction => transaction.commitWorkspace(doc, A.save(doc), proofs))
    const { openWorkspaceJournal, transactionDone } = await import("/src/storageJournal.ts")
    const database = await openWorkspaceJournal()
    const legacy = database.transaction("historyProgress", "readwrite")
    const legacyReady = transactionDone(legacy)
    legacy.objectStore("historyProgress").delete(doc.id)
    await legacyReady
    const post = Worker.prototype.postMessage
    const progressJobs: string[] = []
    let interrupt = true
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = (message as { request?: { kind?: string; workspaceId?: string; mode?: string } })?.request
      if (request?.kind === "history-progress" && request.workspaceId === doc.id) {
        progressJobs.push(request.mode ?? "")
        if (interrupt) {
          interrupt = false
          this.dispatchEvent(new ErrorEvent("error", { message: "History counter worker stopped" }))
          return
        }
      }
      Reflect.apply(post, this, [message, ...args])
    }
    const revision = await storage.readWorkspaceRevision(doc.id)
    let stopped: string
    let unchanged: boolean
    try {
      stopped = await storage.ensureHistoryProgress(doc.id).then(() => "", (error: Error) => error.message)
      unchanged = revision === await storage.readWorkspaceRevision(doc.id)
      await storage.ensureHistoryProgress(doc.id)
      await storage.ensureHistoryProgress(doc.id)
    } finally { Worker.prototype.postMessage = post }
    const column = Object.values(doc.entities).find(entity => entity.kind === "column")!
    await tincanban.switchWorkspace(doc.id, storage)
    await tincanban.executeCommandAsync({ kind: "createItem", parentId: column.id, title: "Saved edit" })
    const reopened = new WorkspaceStorage()
    const loaded = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(doc.id)
    const authorization = await exportAuthorizations(A.save(loaded))
    return { stopped, unchanged, progressJobs, titles: Object.values(loaded.entities).map(entity => "title" in entity ? entity.title : ""), catalog: (await reopened.listWorkspaces()).find(workspace => workspace.id === doc.id)?.title, originalProofsPreserved: proofs.every(proof => authorization.some(record => record.signed.signature === proof.signed.signature)), coveredHashes: authorization.flatMap(record => record.signed.payload.hashes), allHashes: A.getAllChanges(loaded).map(change => A.decodeChange(change).hash) }
  })
  expect(result).toMatchObject({ stopped: "History counter worker stopped", unchanged: true, progressJobs: ["initialize", "initialize"] })
  expect(result.titles).toContain("Saved edit")
  expect(result.catalog).toBe("Current journal")
  expect(result.originalProofsPreserved).toBe(true)
  expect(result.coveredHashes).toEqual(expect.arrayContaining(result.allHashes))
})
