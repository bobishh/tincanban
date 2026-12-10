import { expect, test } from "./support/coverage"

async function traceAdmissionWorkers(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const trace = { created: [] as string[], requests: [] as Array<{ url: string; id: number }>, instances: [] as Worker[] }
    Object.defineProperty(window, "__admissionWorkerTrace", { value: trace })
    const NativeWorker = window.Worker
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args, newTarget) {
        const instance = Reflect.construct(target, args, newTarget) as Worker
        const url = String(args[0])
        trace.created.push(url)
        if (url.includes("workspaceDocumentWorker")) {
          trace.instances.push(instance)
          const post = instance.postMessage.bind(instance)
          Object.defineProperty(instance, "postMessage", {
            value: (message: { id?: number; request?: { kind?: string } }, ...rest: unknown[]) => {
              if (typeof message.id === "number" && message.request?.kind === "incoming-workspace-commit") {
                trace.requests.push({ url, id: message.id })
              }
              return Reflect.apply(post, instance, [message, ...rest])
            },
          })
        }
        return instance
      },
    })
  })
}

type AdmissionWorkerTrace = { created: string[]; requests: Array<{ url: string; id: number }>; instances: Worker[] }

test("Given a saved board, when cold storage restoration stops, then reload restores the same editable board through the worker", async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "stored-editor-snapshot") {
        const mode = sessionStorage.getItem("cold-board-worker")
        if (mode === "interrupt") {
          sessionStorage.setItem("cold-board-worker", "interrupted")
          this.dispatchEvent(new ErrorEvent("error", { message: "Saved board reader stopped" }))
          return
        }
        if (mode === "interrupted") sessionStorage.setItem("cold-board-worker", "retried")
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await page.goto("/")
  const workspaces = page.getByRole("button", { name: "Open workspaces", exact: true })
  await expect(workspaces).toBeEnabled()
  const saved = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    await app.executeCommandAsync({ kind: "createItem", id: "cold-board-card", title: "Retained through reload",
      parentId: app.genericColumns.value[0]!.id })
    const id = app.activeWorkspace.id
    const revision = await defaultStorage.readWorkspaceRevision(id)
    sessionStorage.setItem("cold-board-worker", "interrupt")
    return { id, revision }
  })
  await page.reload()
  await expect(page.getByRole("alert").filter({ hasText: "Saved board reader stopped" })).toBeVisible()
  await page.reload()
  await expect(workspaces).toBeEnabled()
  await expect(page.locator('[data-item-id="cold-board-card"]')).toHaveText(/Retained through reload/)
  const result = await page.evaluate(async id => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { isAutomerge } = await import("/@id/@automerge/automerge/slim")
    const { trackEditorDocument, workspaceEditorOperationCount } = await import("/src/workspaceEditorDocument.ts")
    const revision = await defaultStorage.readWorkspaceRevision(id)
    const nativeOnOpen = isAutomerge(app.getActiveDoc())
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Editable after worker retry" })
    const edited = app.getActiveDoc()!
    const nativeAfterEdit = isAutomerge(edited)
    const editedHeads = (await app.readWorkspaceHeads(id)).sort()
    trackEditorDocument(edited, ["f".repeat(64)], workspaceEditorOperationCount(edited))
    await app.reconcile()
    const recoveredUnknownFrontier = (await app.readWorkspaceHeads(id)).sort().join() === editedHeads.join()
    await app.createWorkspaceAsync("Another board", "blank")
    await app.switchWorkspace(id)
    return { active: app.activeWorkspace.id, revision, worker: sessionStorage.getItem("cold-board-worker"),
      title: app.activeWorkspace.title, nativeOnOpen, nativeAfterEdit, nativeAfterSwitch: isAutomerge(app.getActiveDoc()), recoveredUnknownFrontier }
  }, saved.id)
  expect(result).toEqual({ active: saved.id, revision: saved.revision, worker: "retried", title: "Editable after worker retry",
    nativeOnOpen: false, nativeAfterEdit: false, nativeAfterSwitch: false, recoveredUnknownFrontier: true })
})

test("Given an open saved board, when a command worker stops, then retry commits the edit without opening a native document in the window", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces", exact: true })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { openWorkspaceJournal, requestResult, transactionDone } = await import("/src/storageJournal.ts")
    await app.createWorkspaceAsync("Offline editor", "blank")
    const id = app.activeWorkspace.id
    const database = await openWorkspaceJournal()
    const readCheckpoint = async () => {
      const tx = database.transaction("revisions")
      const row = await requestResult(tx.objectStore("revisions").get(id))
      await transactionDone(tx)
      return row?.workspaceEngine?.bytes as string | undefined
    }
    const genesis = await readCheckpoint()
    const start = await defaultStorage.readWorkspaceRevision(id)
    const originalTitle = app.activeWorkspace.title
    const originalRead = defaultStorage.loadWorkspaceDoc
    const originalSend = Worker.prototype.postMessage
    let attempts = 0, windowReads = 0
    const transactionIds: string[] = []
    defaultStorage.loadWorkspaceDoc = async function (...args) {
      if (args[0] === id) { windowReads++; throw new Error("The edit opened the full document in the window") }
      return Reflect.apply(originalRead, this, args)
    }
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const { id: jobId, request } = message as { id?: number; request?: { kind?: string; transactionId: string } }
      if (request?.kind === "stored-workspace-command") {
        transactionIds.push(request.transactionId)
        if (++attempts === 1) {
          this.dispatchEvent(new ErrorEvent("error", { message: "Workspace command worker stopped" }))
          return
        }
        if (attempts === 3) {
          const receive = this.onmessage
          this.onmessage = event => {
            if (event.data.id === jobId && event.data.result?.editorUpdate) {
              this.dispatchEvent(new ErrorEvent("error", { message: "Worker stopped after saving the command" }))
            } else receive?.call(this, event)
          }
        }
      }
      Reflect.apply(originalSend, this, [message, ...args])
    }
    const edit = () => app.executeCommandAsync({ kind: "renameWorkspace", title: "Command ran off the main thread" })
    try {
      const failure = await edit().then(() => "", error => String(error))
      const unchanged = await defaultStorage.readWorkspaceRevision(id) === start && app.activeWorkspace.title === originalTitle
        && await readCheckpoint() === genesis
      await edit()
      const renamed = await readCheckpoint()
      await app.executeCommandAsync({ kind: "createItem", title: "Saved exactly once", parentId: app.genericColumns.value[0]!.id })
      const withCard = await readCheckpoint()
      const copies = app.workspace.items.filter(item => item.title === "Saved exactly once").length
      return { attempts, windowReads, failure, unchanged, title: app.activeWorkspace.title,
        copies, sameTransactionOnLostReply: transactionIds[2] === transactionIds[3],
        checkpointAdvanced: !!genesis && !!renamed && !!withCard && genesis !== renamed && renamed !== withCard }
    } finally { defaultStorage.loadWorkspaceDoc = originalRead; Worker.prototype.postMessage = originalSend }
  })
  expect(result).toEqual({ attempts: 4, windowReads: 0, failure: expect.stringContaining("Workspace command worker stopped"),
    unchanged: true, title: "Command ran off the main thread", copies: 1, sameTransactionOnLostReply: true, checkpointAdvanced: true })
  await page.reload()
  await expect(page.getByText("Saved exactly once", { exact: true })).toHaveCount(1)
})

test("Given an outdated admission checkpoint, when the startup worker stops, then reload reclassifies the saved board without losing its card", async ({ page }) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "stored-workspace-reclassification") {
        const status = sessionStorage.getItem("reclassification-worker")
        if (status === "interrupt") {
          sessionStorage.setItem("reclassification-worker", "interrupted")
          this.dispatchEvent(new ErrorEvent("error", { message: "Workspace reclassification worker stopped" }))
          return
        }
        if (status === "interrupted") sessionStorage.setItem("reclassification-worker", "retried")
      }
      Reflect.apply(send, this, [message, ...args])
    }
  })
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const saved = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { save } = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.executeCommandAsync({ kind: "createItem", id: "reclassify-retained-card", title: "Retained through reclassification",
      parentId: app.genericColumns.value[0]!.id })
    const doc = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const evidence = (await defaultStorage.loadCausalEvidence(doc.id))!
    evidence.admissionCheckpoint!.policy = "previous-policy"
    await defaultStorage.withWorkspaceTransaction(doc.id, transaction => transaction.commitWorkspace(doc, save(doc), [], undefined, evidence))
    sessionStorage.setItem("reclassification-worker", "interrupt")
    return { id: doc.id, revision: await defaultStorage.readWorkspaceRevision(doc.id) }
  })
  await page.reload()
  await expect(page.getByRole("alert").filter({ hasText: "Workspace reclassification worker stopped" })).toBeVisible()
  expect(await page.evaluate(async id => (await import("/src/storage.ts")).defaultStorage.readWorkspaceRevision(id), saved.id)).toBe(saved.revision)
  await page.reload()
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  await expect(page.locator('[data-item-id="reclassify-retained-card"]')).toHaveText(/Retained through reclassification/)
  expect(await page.evaluate(() => sessionStorage.getItem("reclassification-worker"))).toBe("retried")
  const checkpoint = await page.evaluate(async id => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { admissionPolicy } = await import("/src/sync/workspaceAdmissionCheckpoint.ts")
    const evidence = await defaultStorage.loadCausalEvidence(id)
    return evidence?.admissionCheckpoint?.policy === admissionPolicy()
  }, saved.id)
  expect(checkpoint).toBe(true)
})

test("Given a saved board, when archive eligibility is checked, then only the worker opens the retained history", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled({ timeout: 20_000 })
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { checkpointAdmissionReady } = await import("/src/sync/historyCheckpointSource.ts")
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Archive worker boundary" })
    const id = app.activeWorkspace.id
    const read = defaultStorage.loadCausalEvidence
    const send = Worker.prototype.postMessage
    let checkpointJobs = 0
    let windowReads = 0
    defaultStorage.loadCausalEvidence = async (...args) => {
      if (args[0] === id) {
        windowReads++
        throw new Error("Archive eligibility opened retained history on the window")
      }
      return Reflect.apply(read, defaultStorage, args)
    }
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const request = message as { kind?: string; workspaceId?: string }
      if (request.kind === "checkpoint" && request.workspaceId === id) checkpointJobs++
      Reflect.apply(send, this, [message, ...args])
    }
    try {
      return { eligible: await checkpointAdmissionReady(app, id), checkpointJobs, windowReads }
    } finally {
      defaultStorage.loadCausalEvidence = read
      Worker.prototype.postMessage = send
    }
  })
  expect(result).toEqual({ eligible: true, checkpointJobs: 1, windowReads: 0 })
})

test("Given a saved board advances, when checking a previous frontier, then access and publication exclude later signed heads", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { coversStoredWorkspaceFrontier, readStoredAccessControlGraph } = await import("/src/sync/workspaceDocumentWorkerClient.ts")
    const app = useTincanban()
    const workspaceId = app.activeWorkspace.id
    const earlier = (await app.readWorkspaceHeads(app.activeWorkspace.id)).sort()
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "A newer revision" })
    const latest = (await app.readWorkspaceHeads(app.activeWorkspace.id)).sort()
    const snapshot = { ownershipTransfers: [{ payload: { workspaceHeads: latest } }],
      revocations: [{ payload: { workspaceHeads: earlier } }] }
    const before = await readStoredAccessControlGraph(workspaceId, earlier, snapshot)
    const current = await readStoredAccessControlGraph(workspaceId, latest, snapshot)
    const missing = await readStoredAccessControlGraph(workspaceId, ["f".repeat(64)], snapshot).then(
      () => undefined, (error: Error) => error.message)
    return { before, current, earlier, latest, missing,
      publicationCoversEarlier: await coversStoredWorkspaceFrontier(workspaceId, earlier, latest),
      publicationCoversLater: await coversStoredWorkspaceFrontier(workspaceId, latest, earlier) }
  })
  expect(result.latest).not.toEqual(result.earlier)
  expect(result.before).toEqual(Object.fromEntries(result.earlier.map(head => [head, []])))
  expect(result.current).toEqual({ ...result.before, ...Object.fromEntries(result.latest.map(head => [head, result.earlier])) })
  expect(result.missing).toContain("The requested workspace history is unavailable")
  expect(result).toMatchObject({ publicationCoversEarlier: true, publicationCoversLater: false })
})

test("Given a saved local delta, when recovery needs the full basis, then the document worker reassembles the captured revision", async ({ page }) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } })?.request?.kind === "stored-retained-delta-base") {
        const status = sessionStorage.getItem("retained-delta-document-worker")
        if (status === "interrupt") {
          sessionStorage.setItem("retained-delta-document-worker", "interrupted")
          this.dispatchEvent(new ErrorEvent("error", { message: "Retained delta worker stopped" }))
          return
        }
        sessionStorage.setItem("retained-delta-document-worker", "retried")
      }
      Reflect.apply(send, this, [message, ...args])
    }
  })
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const basis = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { retainedWorkspaceDeltaBase } = await import("/src/stateDeltaAdmission.ts")
    const { localWorkspaceAdmissionAuthority } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Recover journal revision" })
    const doc = app.getActiveDoc()!
    const { credentialFingerprint } = await localWorkspaceAdmissionAuthority(doc, app.getCurrentProfile()!)
    const before = await defaultStorage.readDeltaFrontier(doc.id)
    if (!before?.revision) throw new Error("Missing saved local delta")
    const read = defaultStorage.readDeltaWorkspace
    defaultStorage.readDeltaWorkspace = async () => { throw new Error("Window read the full delta journal") }
    sessionStorage.setItem("retained-delta-document-worker", "interrupt")
    const recover = () => defaultStorage.withWorkspaceTransaction(doc.id, transaction =>
      retainedWorkspaceDeltaBase(doc, transaction, credentialFingerprint))
    const failure = await recover().then(() => "", (error: Error) => error.message)
    const result = await recover().finally(() => { defaultStorage.readDeltaWorkspace = read })
    if (!result) throw new Error("Missing retained basis")
    const rebuilt = A.load(result.document)
    try {
      return { title: rebuilt.title, failure, headsMatch: A.getHeads(rebuilt).sort().join() === before.heads.join(),
        sameRevision: (await defaultStorage.readDeltaFrontier(doc.id))?.revision === before.revision }
    } finally { A.free(rebuilt) }
  })
  expect(basis).toEqual({ title: "Recover journal revision", failure: "Retained delta worker stopped", headsMatch: true, sameRevision: true })
  expect(await page.evaluate(() => sessionStorage.getItem("retained-delta-document-worker"))).toBe("retried")
})

test("Given a saved board without a delta basis, when preparing an edit, then retry installation without opening the board in the window", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { prepareLocalDeltaAdmission } = await import("/src/stateDeltaAdmission.ts")
    const { exportDocumentAuthorizationBundle, recoverStoredWorkspaceAdmission } = await import("/src/sync/changeAuthorization.ts")
    const { save } = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.createWorkspaceAsync("Delta preparation fixture", "blank")
    const id = app.activeWorkspace.id, profile = app.getCurrentProfile()!
    const doc = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const bundle = await exportDocumentAuthorizationBundle(doc, profile)
    const verified = await recoverStoredWorkspaceAdmission(id, save(doc), bundle, [])
    await defaultStorage.withWorkspaceTransaction(id, transaction => transaction.commitWorkspace(doc,
      verified.authorizedDocument, verified.verifiedAuthorizations, undefined, { bytes: verified.rawBytes,
        decisions: verified.decisions, authorizationEvidence: verified.authorizationEvidence, admissionCheckpoint: verified.admissionCheckpoint }))
    const start = await defaultStorage.readWorkspaceRevision(id)
    const absent = !await defaultStorage.readDeltaFrontier(id)
    const send = Worker.prototype.postMessage, load = defaultStorage.loadWorkspaceDoc
    let attempts = 0
    defaultStorage.loadWorkspaceDoc = async () => { throw new Error("Window opened the saved basis") }
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "stored-delta-admission" && ++attempts === 1) {
        this.dispatchEvent(new ErrorEvent("error", { message: "Delta preparation worker stopped" }))
        return
      }
      Reflect.apply(send, this, [message, ...args])
    }
    try {
      const prepare = () => prepareLocalDeltaAdmission(id, defaultStorage, profile)
      const failure = await prepare().then(() => "", (error: Error) => error.message)
      const unchanged = start === await defaultStorage.readWorkspaceRevision(id) && !await defaultStorage.readDeltaFrontier(id)
      await prepare()
      const installed = Boolean(await defaultStorage.readDeltaFrontier(id))
      return { absent, attempts, failure, unchanged, installed }
    } finally { Worker.prototype.postMessage = send; defaultStorage.loadWorkspaceDoc = load }
  })
  expect(result).toEqual({ absent: true, attempts: 2, failure: "Delta preparation worker stopped", unchanged: true, installed: true })
})

test("Given a saved delta journal, when a full snapshot is read, then a worker failure rejects the read and retry reconstructs it", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { readWorkspaceSnapshot } = await import("/src/storageJournal.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    await app.executeCommandAsync({ kind: "renameWorkspace", title: "Assembled in the snapshot worker" })
    const id = app.activeWorkspace.id
    const frontier = await defaultStorage.readDeltaFrontier(id)
    if (!frontier?.revision) throw new Error("Missing retained delta journal")
    const post = Worker.prototype.postMessage
    let jobs = 0
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "stored-materialized-snapshot" && ++jobs === 1) {
        this.dispatchEvent(new ErrorEvent("error", { message: "Snapshot worker stopped" }))
        return
      }
      Reflect.apply(post, this, [message, ...args])
    }
    try {
      const failure = await readWorkspaceSnapshot(id).then(() => "", (error: Error) => error.message)
      const snapshot = await readWorkspaceSnapshot(id)
      if (!snapshot) throw new Error("Snapshot worker did not return the saved board")
      const doc = A.load(snapshot.bytes)
      try { return { failure, jobs, title: doc.title, matchingHeads: A.getHeads(doc).sort().join() === frontier.heads.join() } }
      finally { A.free(doc) }
    } finally { Worker.prototype.postMessage = post }
  })
  expect(result).toEqual({ failure: "Snapshot worker stopped", jobs: 2, title: "Assembled in the snapshot worker", matchingHeads: true })
})

test("Given an already admitted board, when its exact signed evidence repeats, then it needs no new Worker", async ({ page }) => {
  await traceAdmissionWorkers(page)
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const tincanban = (await import("/src/test/stateFixture.ts")).useTincanban()
    await tincanban.whenReady()
    const bytes = await tincanban.readWorkspaceBytes(tincanban.activeWorkspace.id)
    const { exportAuthorizationBundle } = await import("/src/sync/changeAuthorization.ts")
    const proof = await exportAuthorizationBundle(bytes, tincanban.getCurrentProfile()!)
    const trace = (window as unknown as { __admissionWorkerTrace: AdmissionWorkerTrace }).__admissionWorkerTrace
    const createdBefore = trace.created.length
    const original = window.Worker
    window.Worker = class { constructor() { throw new Error("Unexpected repeated admission") } } as unknown as typeof Worker
    try {
      const start = performance.now()
      await tincanban.mergeAuthorizedWorkspace(tincanban.activeWorkspace.id, bytes, proof)
      return { duration: performance.now() - start, createdBefore, createdAfter: trace.created.length }
    } finally { window.Worker = original }
  })
  expect(result.duration).toBeLessThan(1000)
  expect(result.createdAfter).toBe(result.createdBefore)
  console.info(`Exact evidence replay: ${Math.round(result.duration)}ms; no new Worker constructed`)
})

test("Given a new signed snapshot, when invitation preflight is retried, then only the worker opens it and nothing is committed", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { exportAuthorizationBundle, prepareLocalChangeAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const remote = A.change(A.clone(base), draft => { draft.title = "Preflight only" })
    const bytes = A.save(remote)
    const profile = app.getCurrentProfile()!
    const bundle = await exportAuthorizationBundle(A.save(base), profile)
    const proofs = await prepareLocalChangeAuthorizations(remote, profile, A.getChangesMetaSince(remote, A.getHeads(base)).map(change => change.hash))
    const before = await defaultStorage.readWorkspaceRevision(base.id)
    const post = Worker.prototype.postMessage
    const load = defaultStorage.loadWorkspaceDoc
    let jobs = 0
    let windowReads = 0
    defaultStorage.loadWorkspaceDoc = async () => {
      windowReads++
      throw new Error("Invitation preflight opened Automerge in the window")
    }
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "incoming-workspace-preflight" && ++jobs === 1) {
        this.dispatchEvent(new ErrorEvent("error", { message: "Incoming preflight worker stopped" }))
        return
      }
      Reflect.apply(post, this, [message, ...args])
    }
    try {
      const evidence = { ...bundle, records: [...bundle.records, ...proofs] }
      const validate = () => app.validateAuthorizedWorkspace(base.id, bytes, evidence)
      const failure = await validate().then(() => "", (error: Error) => error.message)
      await validate()
      const malformed = await app.validateAuthorizedWorkspace(base.id, new Uint8Array([0xff]), evidence).then(() => null,
        (error: Error) => ({ name: error.name, cause: error.cause }))
      return { failure, jobs, windowReads, malformed, unchanged: before === await defaultStorage.readWorkspaceRevision(base.id),
        currentTitle: app.getActiveDoc()!.title, originalTitle: base.title }
    } finally {
      Worker.prototype.postMessage = post
      defaultStorage.loadWorkspaceDoc = load
      A.free(remote)
    }
  })
  expect(result).toMatchObject({ failure: "Incoming preflight worker stopped", jobs: 3, windowReads: 0,
    malformed: { name: "WorkspaceDocumentRejected", cause: { code: "invalid_workspace_bytes" } }, unchanged: true })
  expect(result.currentTitle).toBe(result.originalTitle)
})

test("Given an incoming signed edit, when the worker or session fails, then durable history stays put until a successful retry", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const result = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { exportAuthorizationBundle, prepareLocalChangeAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const remote = A.change(A.clone(base), draft => { draft.title = "Committed by the worker" })
    const bytes = A.save(remote)
    const profile = app.getCurrentProfile()!
    const bundle = await exportAuthorizationBundle(A.save(base), profile)
    const proofs = await prepareLocalChangeAuthorizations(remote, profile, A.getChangesMetaSince(remote, A.getHeads(base)).map(change => change.hash))
    const authorization = { ...bundle, records: [...bundle.records, ...proofs] }
    const before = await defaultStorage.readWorkspaceRevision(base.id)
    const post = Worker.prototype.postMessage
    const load = defaultStorage.loadWorkspaceDoc
    let jobs = 0
    let windowReads = 0
    let notifications = 0
    const stop = app.subscribeLocalChanges(() => { notifications++ })
    defaultStorage.loadWorkspaceDoc = async () => {
      windowReads++
      throw new Error("Incoming commit opened storage in the window")
    }
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      if ((message as { request?: { kind?: string } }).request?.kind === "incoming-workspace-commit" && ++jobs === 1) {
        this.dispatchEvent(new ErrorEvent("error", { message: "Incoming commit worker stopped" }))
        return
      }
      Reflect.apply(post, this, [message, ...args])
    }
    const receive = (guard?: () => Promise<void>) => app.mergeAuthorizedWorkspace(base.id, bytes, authorization, undefined, undefined, guard)
    try {
      const crashed = await receive().then(() => null, (error: Error) => error.message)
      const aborted = await receive(async () => { throw new Error("Receive session expired") }).then(() => null, (error: Error) => error.message)
      const untouched = before === await defaultStorage.readWorkspaceRevision(base.id) && notifications === 0
      await receive()
      await receive()
      return { crashed, aborted, untouched, notifications, jobs, windowReads,
        title: app.getActiveDoc()!.title, committed: before !== await defaultStorage.readWorkspaceRevision(base.id) }
    } finally {
      stop()
      Worker.prototype.postMessage = post
      defaultStorage.loadWorkspaceDoc = load
      A.free(remote)
    }
  })
  expect(result).toEqual({ crashed: "Incoming commit worker stopped", aborted: "Receive session expired", untouched: true,
    notifications: 1, jobs: 3, windowReads: 0, title: "Committed by the worker", committed: true })
})

test("Given a large signed peer history, when admission runs, then board controls stay responsive until durable commit", async ({ page }) => {
  test.setTimeout(120_000)
  await traceAdmissionWorkers(page)
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { prepareLocalChangeAuthorizations, exportAuthorizationBundle } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const tincanban = useTincanban()
    await tincanban.whenReady()
    const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(tincanban.activeWorkspace.id)
    const profile = tincanban.getCurrentProfile()!
    let remote = A.clone(base)
    for (let index = 0; index < 20_001; index++) {
      remote = A.change(remote, draft => { draft.title = `Remote history ${index}` })
    }
    const hashes = A.getChangesMetaSince(remote, A.getHeads(base)).map(change => change.hash)
    const bundle = await exportAuthorizationBundle(A.save(base), profile)
    const proofs = [...bundle.records]
    for (let offset = 0; offset < hashes.length; offset += 256) {
      proofs.push(...await prepareLocalChangeAuthorizations(remote, profile, hashes.slice(offset, offset + 256)))
    }
    const fixture = { id: base.id, bytes: A.save(remote), authorization: { ...bundle, records: proofs }, before: A.getHeads(base) }
    Object.assign(window, { admissionFixture: fixture, admissionState: "ready" })
  })
  const requestsBefore = await page.evaluate(() =>
    (window as unknown as { __admissionWorkerTrace: AdmissionWorkerTrace }).__admissionWorkerTrace.requests.length,
  )
  await page.evaluate(() => {
    const state = window as unknown as { admissionFixture: { id: string; bytes: Uint8Array; authorization: unknown }; admissionState: string; admissionPromise: Promise<void> }
    state.admissionState = "pending"
    state.admissionPromise = import("/src/test/stateFixture.ts").then(({ useTincanban }) => useTincanban().mergeAuthorizedWorkspace(
      state.admissionFixture.id, state.admissionFixture.bytes, state.admissionFixture.authorization,
    )).then(() => { state.admissionState = "committed" }, error => { state.admissionState = `failed: ${String(error)}` })
  })
  await expect.poll(() => page.evaluate(() => {
    const trace = (window as unknown as { __admissionWorkerTrace: AdmissionWorkerTrace }).__admissionWorkerTrace
    return trace.requests.length
  })).toBeGreaterThan(requestsBefore)
  const clickStarted = Date.now()
  await page.getByRole("button", { name: "Open workspaces" }).click({ timeout: 1500 })
  await expect(page.getByRole("dialog", { name: "Workspaces", exact: true })).toBeVisible({ timeout: 1500 })
  const menuLatencyMs = Date.now() - clickStarted
  expect(await page.evaluate(() => (window as unknown as { admissionState: string }).admissionState)).toBe("pending")
  console.info(`Admission Worker: 20,001 changes; menu visible in ${menuLatencyMs}ms while validation pending`)
  await page.evaluate(async () => {
    const A = await import("/@id/@automerge/automerge/slim")
    const state = window as unknown as { admissionFixture: { id: string; before: string[] }; admissionState: string }
    const durable = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(state.admissionFixture.id)
    if (state.admissionState === "pending" && JSON.stringify(A.getHeads(durable)) !== JSON.stringify(state.admissionFixture.before)) {
      throw new Error("Unverified candidate reached durable storage")
    }
  })
  await expect.poll(() => page.evaluate(() => (window as unknown as { admissionState: string }).admissionState), { timeout: 60_000 }).toBe("committed")
  // Keep the tab alive until the resulting automatic archive is durable.
  // Reloading immediately after commit can cancel a slow capture and hide a stall.
  await expect.poll(() => page.evaluate(async () => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { admissionFixture } = window as unknown as { admissionFixture: { id: string } }
    return await defaultStorage.readWorkspaceBaselineId(admissionFixture.id)
  }), { timeout: 60_000 }).toBeTruthy()
  await page.reload()
  // Cold startup restores the accepted history before enabling board controls.
  // Its duration is separate from the menu responsiveness assertion above.
  expect(await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    await useTincanban().whenReady()
    return useTincanban().getActiveDoc()!.title
  })).toBe("Remote history 20000")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
})

for (const failure of ["worker startup", "forged signature"] as const) {
  test(`Given ${failure} fails admission, when a candidate arrives, then document and notifications remain unchanged`, async ({ page }) => {
    await traceAdmissionWorkers(page)
    await page.goto("/")
    await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
    const result = await page.evaluate(async failure => {
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const { prepareLocalChangeAuthorizations, exportAuthorizationBundle, exportAuthorizations } = await import("/src/sync/changeAuthorization.ts")
      const A = await import("/@id/@automerge/automerge/slim")
      const tincanban = useTincanban()
      await tincanban.whenReady()
      const base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(tincanban.activeWorkspace.id)
      const remote = A.change(A.clone(base), draft => { draft.title = "Must not commit" })
      const proofs = await prepareLocalChangeAuthorizations(remote, tincanban.getCurrentProfile()!, A.getChangesMetaSince(remote, A.getHeads(base)).map(change => change.hash))
      const bundle = await exportAuthorizationBundle(A.save(base), tincanban.getCurrentProfile()!)
      const beforeProofs = JSON.stringify(await exportAuthorizations(A.save(base)))
      let notifications = 0
      const stop = tincanban.subscribeLocalChanges(() => { notifications++ })
      const originalWorker = window.Worker
      if (failure === "worker startup") {
        const trace = (window as unknown as { __admissionWorkerTrace: AdmissionWorkerTrace }).__admissionWorkerTrace
        const existing = trace.instances.at(-1)
        existing?.dispatchEvent(new ErrorEvent("error", { message: "simulated document worker failure" }))
        window.Worker = class { constructor() { throw new Error("Worker blocked") } } as unknown as typeof Worker
      }
      else proofs[0]!.signed.signature += "forged"
      let error = ""
      try { await tincanban.mergeAuthorizedWorkspace(base.id, A.save(remote), { ...bundle, records: [...bundle.records, ...proofs] }) }
      catch (cause) { error = String(cause) }
      finally { window.Worker = originalWorker; stop() }
      const durable = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(base.id)
      return { error, notifications, before: A.getHeads(base), after: A.getHeads(durable), ui: (await tincanban.readWorkspaceHeads(tincanban.activeWorkspace.id)), beforeProofs, afterProofs: JSON.stringify(await exportAuthorizations(A.save(durable))) }
    }, failure)
    expect(result.error).toMatch(failure === "worker startup" ? /Worker blocked/ : /signature/i)
    expect(result.notifications).toBe(0)
    expect(result.after).toEqual(result.before)
    expect(result.ui).toEqual(result.before)
    expect(result.afterProofs).toBe(result.beforeProofs)
  })
}
