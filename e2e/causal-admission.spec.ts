import { expect, test } from "./support/coverage"

test("Given a quarantined edit, when dismissing, restoring, and authorizing it, then only the signed resolution updates the board", async ({ page }) => {
  await page.goto("/")
  const hash = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    await app.createWorkspaceAsync("Review board", "blank")
    const { quarantineFixtureEdit } = await import("/e2e/support/nativeDocument.ts")
    return quarantineFixtureEdit(app.activeWorkspace.id, draft => { draft.title = "Reviewed title" })
  })

  await page.reload()
  const active = page.getByRole("region", { name: "Workspace change review" }).locator("li").filter({ hasText: hash })
  const history = page.getByRole("region", { name: "Workspace review history" }).locator("li").filter({ hasText: hash })
  const reviewedBoard = page.getByRole("region", { name: "Reviewed title", exact: true })
  await expect(reviewedBoard).toHaveCount(0)
  await active.getByRole("button", { name: "Dismiss review", exact: true }).click()
  await expect(history.getByRole("button", { name: "Restore review", exact: true })).toBeEnabled()
  await page.reload()
  await history.getByRole("button", { name: "Restore review", exact: true }).click()
  await active.getByRole("button", { name: "Create authorized change from this review" }).click()
  await expect(history.getByText("Authorized change saved", { exact: true })).toBeVisible()
  await page.reload()
  await expect(history.getByText("Authorized change saved", { exact: true })).toBeVisible()
  await expect(reviewedBoard).toBeVisible()
})

test("Given an offline editor change accepted before revocation, when the signed revocation arrives, then the projection retracts and review creates a new authorized change", async ({ page }) => {
  test.setTimeout(90_000)
  await page.addInitScript(() => {
    const jobs: string[] = []
    Object.assign(window, { causalReviewWorkerJobs: jobs })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const job = message as { id?: number; request?: { kind?: string; reviewChangeHash?: string; action?: string } }
      const kind = job?.request?.kind
      const review = kind === "stored-workspace-command" && !!job.request?.reviewChangeHash
      const action = kind === "workspace-engine" && job.request?.action ? JSON.parse(job.request.action) : null
      const incoming = action?.type === "dispatch" && action.event?.type === "peerFrame"
      if (kind === "stored-causal-preview" || kind === "causal-review-dismissal" ||
          review) jobs.push(kind!)
      if (incoming) jobs.push("incoming-peer-frame")
      const fixture = window as Window & { stopRemoteCausalWorker?: boolean; stopLocalCausalWorker?: boolean; loseLocalCommitReply?: boolean }
      if (incoming && fixture.stopRemoteCausalWorker) {
        fixture.stopRemoteCausalWorker = false
        this.dispatchEvent(new ErrorEvent("error", { message: "Remote causal worker stopped" }))
        return
      }
      if (review && fixture.stopLocalCausalWorker) {
        fixture.stopLocalCausalWorker = false
        this.dispatchEvent(new ErrorEvent("error", { message: "Local causal worker stopped" }))
        return
      }
      if (review && fixture.loseLocalCommitReply) {
        fixture.loseLocalCommitReply = false
        const receive = this.onmessage
        this.onmessage = (event: MessageEvent<{ id: number; result?: { editorUpdate?: unknown } }>) => {
          if (event.data.id !== job.id || !event.data.result?.editorUpdate) {
            receive?.call(this, event)
            return
          }
          this.onmessage = receive
          sessionStorage.setItem("local-commit-reply-lost", "yes")
          this.dispatchEvent(new ErrorEvent("error", { message: "Local commit reply was lost" }))
        }
      }
      Reflect.apply(post, this, [message, ...args])
    }
  })
  await page.goto("/")
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled({ timeout: 20_000 })

  const fixture = await page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { executeCommand } = await import("/src/domain/commands.ts")
    const { canonicalizeJson, sha256Base64Url, signEnvelope } = await import("/src/domain/identity.ts")
    const { resolveSigningContext } = await import("/src/domain/signingContext.ts")
    const { createCausalEditorPeer } = await import("/e2e/support/causalPeer.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    let stage = "initialize"
    try {

    const app = useTincanban()
    await app.whenReady()
    let base = app.getActiveDoc()!
    const column = Object.values(base.entities).find(entity => entity.kind === "column")!
    stage = "seed owner item"
    await app.executeCommandAsync({ kind: "createItem", parentId: column.id, title: "Baseline item" })
    base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const item = Object.values(base.entities).find(entity => "title" in entity && entity.title === "Baseline item")!
    const originalTitle = base.title
    const peer = await createCausalEditorPeer(base.id)
    const editor = peer.guest
    const grantHash = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(peer.grant)))
    const editorBase = A.clone(base, crypto.randomUUID().replaceAll("-", ""))
    stage = "create editor change"
    const editorSigningContext = async (purpose: "actor-binding" | "change-proof", binding: Record<string, string | number>) =>
      resolveSigningContext({ profile: editor, certificates: [editor.certificate], purpose, binding, authorityRevision: "fixture-authorized-editor",
        current: async () => ({ personId: editor.identity.personId, deviceId: editor.device.deviceId, authorityRevision: "fixture-authorized-editor" }) })
    const command = await executeCommand(editorBase, { kind: "patchItem", entityId: item.id, title: "Offline editor draft" }, editor, editor.device.deviceId, grantHash, editorSigningContext)
    if (!command.ok) throw new Error(command.error.message)
    const changeHash = command.value.receipt.changeHash
    const proof = await signEnvelope(editor.privateKeys.devicePrivateKey, {
      kind: "workspace-changes" as const, version: 1 as const, workspaceId: base.id,
      hashes: [changeHash], personId: editor.identity.personId, deviceId: editor.device.deviceId,
    }, editor.device.deviceId)
    const [change] = A.getChanges(editorBase, command.value.newDoc)
    if (!change) throw new Error("Editor fixture change unavailable")
    stage = "accept signed editor peer frame"
    await peer.deliver(change, { signed: proof, publicKey: editor.identity.publicKey, certificates: [editor.certificate], grant: peer.grant })
    stage = "accept owner descendant before revocation"
    await app.executeCommandAsync({ kind: "patchItem", entityId: item.id, body: "Owner follow-up waits for review" })
    const [dependentHash] = await app.readWorkspaceHeads(base.id)
    if (!dependentHash) throw new Error("Owner descendant unavailable")
    stage = "admit signed device revocation"
    await peer.revoke()
    const { readWorkspaceEngineCheckpoint } = await import("/src/storageJournal.ts")
    const { evaluateWorkspaceCheckpointInWorker } = await import("/src/runtime/workspaceEnginePolicy.ts")
    const checkpoint = await readWorkspaceEngineCheckpoint(base.id)
    if (!checkpoint) throw new Error("Causal checkpoint unavailable")
    const { reviewEvidence } = await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes,
      { type: "inspectReviewEvidence" })
    if (!reviewEvidence) throw new Error("Causal evidence unavailable")
    const raw = { bytes: Uint8Array.from(reviewEvidence.rawDocument), decisions: reviewEvidence.decisions }
    const projected = await (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(base.id)
    if (!raw || !projected) throw new Error("Causal evidence was not durably committed")
    stage = "verify raw evidence"
    stage = "return fixture"
    return {
      workspaceId: base.id,
      originalTitle,
      changeHash,
      dependentHash,
      rawBytes: Array.from(raw.bytes),
      decision: raw.decisions.find(item => item.hash === changeHash)?.status.type,
      dependentDecision: raw.decisions.find(item => item.hash === dependentHash)?.status.type,
      projectedTitle: projected.doc.title,
      projectedItemTitle: (projected.doc.entities[item.id] as { title?: string } | undefined)?.title,
      baselineItemTitle: item.title,
      itemId: item.id,
    }
    } catch (error) { throw new Error(`${stage}: ${error instanceof Error ? error.stack : String(error)}`, { cause: error }) }
  })

  await expect(page.getByRole("region", { name: "Workspace change review" })).toBeVisible()
  const review = page.getByRole("region", { name: "Workspace change review" })
  await expect(review.getByRole("button", { name: "Create authorized change from this review" })).toBeVisible()
  const originalEntry = review.locator("li").filter({ hasText: fixture.changeHash })
  await expect(originalEntry.getByRole("list", { name: "Draft field changes" })).toContainText("Offline editor draft")
  const dependentEntry = review.locator("li").filter({ hasText: fixture.dependentHash })
  await expect(dependentEntry.getByText("Waiting for dependency", { exact: true })).toBeVisible()
  await expect(dependentEntry.getByRole("list", { name: "Draft field changes" })).toContainText("Owner follow-up waits for review")
  await expect(dependentEntry.getByRole("button", { name: "Create authorized change from this review" })).toHaveCount(0)
  expect(fixture.decision).toBe("quarantined")
  expect(fixture.dependentDecision).toBe("pending")
  expect(fixture.projectedTitle).toBe(fixture.originalTitle)
  expect(fixture.projectedItemTitle).toBe(fixture.baselineItemTitle)
  await expect.poll(() => page.evaluate(async () => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    await useTincanban().whenReady()
    return useTincanban().getActiveDoc()!.title
  })).toBe(fixture.originalTitle)

  // The raw graph, its immutable change bytes, and classification survive a
  // cold reload even though the user-facing projection excluded that change.
  await page.reload()
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const reloadedReview = page.getByRole("region", { name: "Workspace change review" })
  await expect(reloadedReview.getByRole("button", { name: "Create authorized change from this review" })).toBeVisible()
  const afterReload = await page.evaluate(async hash => {
    const { causalEvidence } = await import("/e2e/support/causalPeer.ts")
    const evidence = await causalEvidence((await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id)
    return { sameRawBytes: Array.from(evidence.bytes).join(",") === hash.rawBytes.join(","),
      decision: evidence.decisions.find(item => item.hash === hash.changeHash)?.status.type,
      dependentDecision: evidence.decisions.find(item => item.hash === hash.dependentHash)?.status.type }
  }, fixture)
  expect(afterReload).toEqual({ sameRawBytes: true, decision: "quarantined", dependentDecision: "pending" })
  await expect(reloadedReview.locator("li").filter({ hasText: fixture.changeHash })
    .getByRole("list", { name: "Draft field changes" })).toContainText("Offline editor draft")

  // A failed review write leaves the SDK checkpoint unchanged and can be retried.
  const retryError = await page.evaluate(async ({ workspaceId, changeHash }) => {
    const { defaultStorage, setStorageFailureHookForTest } = await import("/src/storage.ts")
    const { reviewCausalChange } = await import("/src/statePersistence.ts")
    const before = await defaultStorage.readWorkspaceRevision(workspaceId)
    setStorageFailureHookForTest(true)
    try {
      const failure = await reviewCausalChange(changeHash).then(() => "unexpected success", error => String(error))
      return { failure, unchanged: await defaultStorage.readWorkspaceRevision(workspaceId) === before }
    } finally { setStorageFailureHookForTest(false) }
  }, fixture)
  expect(retryError).toEqual({ failure: expect.stringMatching(/Storage failure injected/), unchanged: true })
  await page.reload()
  await expect(page.getByRole("button", { name: "Open workspaces" })).toBeEnabled()
  const retriedReview = page.getByRole("region", { name: "Workspace change review" })
  await expect(retriedReview.getByRole("button", { name: "Create authorized change from this review" })).toBeVisible()
  await expect(retriedReview.locator("li").filter({ hasText: fixture.changeHash })
    .getByRole("list", { name: "Draft field changes" })).toContainText("Offline editor draft")
  await test.step("Reload the review through a fresh worker after the previous worker stops", async () => {
    const result = await page.evaluate(async () => {
      const { defaultStorage } = await import("/src/storage.ts")
      const { refreshCausalReview } = await import("/src/stateCausalReviewLoader.ts")
      const { stateRuntime } = await import("/src/stateContext.ts")
      const read = defaultStorage.loadCausalEvidence
      const post = Worker.prototype.postMessage
      let jobs = 0
      let windowReads = 0
      defaultStorage.loadCausalEvidence = async () => {
        windowReads++
        throw new Error("Review read full causal evidence on the window")
      }
      Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
        if ((message as { request?: { kind?: string } }).request?.kind === "stored-causal-preview" && ++jobs === 1) {
          this.dispatchEvent(new ErrorEvent("error", { message: "Review worker stopped" }))
          return
        }
        Reflect.apply(post, this, [message, ...args])
      }
      try {
        await refreshCausalReview()
        const error = stateRuntime.causalReviewError.value
        await refreshCausalReview()
        return { error, retryError: stateRuntime.causalReviewError.value, jobs, windowReads }
      } finally {
        defaultStorage.loadCausalEvidence = read
        Worker.prototype.postMessage = post
      }
    })
    expect(result).toEqual({ error: "Workspace change review could not load. Reload to retry.", retryError: "", jobs: 2, windowReads: 0 })
    await expect(retriedReview.locator("li").filter({ hasText: fixture.changeHash })
      .getByRole("list", { name: "Draft field changes" })).toContainText("Offline editor draft")
  })
  const pending = retriedReview.locator("li").filter({ hasText: fixture.dependentHash })
  await pending.getByRole("button", { name: "Dismiss review", exact: true }).click()
  const dismissed = page.getByRole("region", { name: "Workspace review history" }).locator("li").filter({ hasText: fixture.dependentHash })
  await dismissed.getByRole("button", { name: "Restore review", exact: true }).click()
  await expect(pending.getByText("Waiting for dependency", { exact: true })).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { causalReviewWorkerJobs: string[] }).causalReviewWorkerJobs
    .filter(kind => kind === "causal-review-dismissal"))).toHaveLength(2)

  const received = await page.evaluate(async fixture => {
    const { executeCommand } = await import("/src/domain/commands.ts")
    const { signEnvelope } = await import("/src/domain/identity.ts")
    const { resolveSigningContext } = await import("/src/domain/signingContext.ts")
    const { createCausalOwnerPeer, causalEvidence } = await import("/e2e/support/causalPeer.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const source = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(fixture.workspaceId)
    const peer = await createCausalOwnerPeer(fixture.workspaceId), owner = peer.profile
    const signing = async (purpose: "actor-binding" | "change-proof", binding: Record<string, string | number>) =>
      resolveSigningContext({ profile: owner, certificates: peer.certificates, purpose, binding, authorityRevision: "fixture-owner",
        current: async () => ({ personId: owner.identity.personId, deviceId: owner.device.deviceId, authorityRevision: "fixture-owner" }) })
    const command = await executeCommand(source, { kind: "patchItem", entityId: fixture.itemId, body: "Fresh owner update" },
      owner, owner.device.deviceId, undefined, signing)
    if (!command.ok) throw new Error(command.error.message)
    const { newDoc, receipt } = command.value
    try {
      const [change] = A.getChanges(source, newDoc)
      if (!change) throw new Error("Owner peer change unavailable")
      const signed = await signEnvelope(owner.privateKeys.devicePrivateKey, { kind: "workspace-changes" as const, version: 1 as const,
        workspaceId: fixture.workspaceId, hashes: [receipt.changeHash], personId: owner.identity.personId, deviceId: owner.device.deviceId }, owner.device.deviceId)
      await peer.sender.commitSignedChange(change, { signed, publicKey: owner.identity.publicKey, certificates: peer.certificates })
      ;(window as Window & { stopRemoteCausalWorker?: boolean }).stopRemoteCausalWorker = true
      const failure = await peer.sender.flushPeer("owner").then(() => "", error => String(error))
      // Review decisions only retain rejected or pending changes. Check signed
      // admission against the committed editor projection, including after failure.
      const admitted = async () => {
        const saved = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(fixture.workspaceId)
        try { return A.getChangesMetaSince(saved, []).some(change => change.hash === receipt.changeHash) }
        finally { A.free(saved) }
      }
      const unchanged = !await admitted()
      await peer.sender.flushPeer("owner")
      const evidence = await causalEvidence(fixture.workspaceId)
      const status = (hash: string) => evidence.decisions.find(change => change.hash === hash)?.status.type
      return { failure, unchanged, admitted: await admitted() && evidence.authorizationEvidence.some(record => record.signed.payload.hashes.includes(receipt.changeHash)), rejected: status(fixture.changeHash), dependent: status(fixture.dependentHash),
        worker: (window as Window & { causalReviewWorkerJobs: string[] }).causalReviewWorkerJobs.includes("incoming-peer-frame") }
    } finally { A.free(newDoc); A.free(source) }
  }, fixture)
  expect(received).toEqual({ failure: expect.stringContaining("Remote causal worker stopped"), unchanged: true,
    admitted: true, rejected: "quarantined", dependent: "pending", worker: true })

  const localReview = await page.evaluate(async ({ workspaceId, changeHash }) => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { reviewCausalChange } = await import("/src/statePersistence.ts")
    const app = useTincanban()
    const before = await defaultStorage.readWorkspaceRevision(workspaceId)
    const readEvidence = defaultStorage.loadCausalEvidence
    const readDocument = defaultStorage.loadWorkspaceDoc
    let windowReads = 0
    defaultStorage.loadCausalEvidence = async (...args) => {
      if (args[0] === workspaceId) {
        windowReads++
        throw new Error("Local commit read full evidence in the window")
      }
      return Reflect.apply(readEvidence, defaultStorage, args)
    }
    defaultStorage.loadWorkspaceDoc = async (...args) => {
      if (args[0] === workspaceId) {
        windowReads++
        throw new Error("Review opened a full document in the window")
      }
      return Reflect.apply(readDocument, defaultStorage, args)
    }
    const doc = app.getActiveDoc()
    const worker = window as Window & { stopLocalCausalWorker?: boolean; loseLocalCommitReply?: boolean }
    worker.stopLocalCausalWorker = true
    try {
      const failure = await reviewCausalChange(changeHash).then(() => "", (error: Error) => error.message)
      const unchanged = doc === app.getActiveDoc() && before === await defaultStorage.readWorkspaceRevision(workspaceId)
      worker.loseLocalCommitReply = true
      await reviewCausalChange(changeHash)
      const jobs = (window as Window & { causalReviewWorkerJobs: string[] }).causalReviewWorkerJobs
      return { failure, unchanged, windowReads, lostReply: sessionStorage.getItem("local-commit-reply-lost"),
        localCommitJobs: jobs.filter(kind => kind === "stored-workspace-command").length }
    } finally {
      defaultStorage.loadCausalEvidence = readEvidence
      defaultStorage.loadWorkspaceDoc = readDocument
    }
  }, fixture)
  expect(localReview).toEqual({ failure: "Local causal worker stopped", unchanged: true, windowReads: 0, lostReply: "yes", localCommitJobs: 3 })
  await expect.poll(() => page.evaluate(async hash => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    const { causalEvidence } = await import("/e2e/support/causalPeer.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.whenReady()
    const doc = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const evidence = await causalEvidence(doc.id)
    const metadata = A.getChangesMetaSince(doc, []).map(change => ({ hash: change.hash, message: change.message }))
    const source = evidence.decisions.find(item => item.hash === hash.changeHash)
    const reviewChanges = metadata.filter(change => {
      try { return (JSON.parse(change.message ?? "") as { sourceChangeHash?: string }).sourceChangeHash === hash.changeHash }
      catch { return false }
    })
    const [reviewChange] = reviewChanges
    return { sourceStatus: source?.status.type, reviewHash: reviewChange?.hash,
      reviewCount: reviewChanges.length,
      projectedItemTitle: (doc.entities[hash.itemId] as { title?: string } | undefined)?.title,
      hasNewSignedAuthorization: evidence.authorizationEvidence.some(record => record.signed.payload.hashes.includes(reviewChange?.hash ?? "")) }
  }, fixture), { timeout: 15_000 }).toMatchObject({ sourceStatus: "quarantined", reviewHash: expect.any(String), reviewCount: 1,
    projectedItemTitle: "Offline editor draft", hasNewSignedAuthorization: true })
  const reviewHistory = page.getByRole("region", { name: "Workspace review history" })
  await expect(reviewHistory).toContainText(fixture.changeHash)
  await expect(reviewHistory.locator("li").filter({ hasText: fixture.changeHash }).getByText("Authorized change saved")).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { causalReviewWorkerJobs: string[] }).causalReviewWorkerJobs))
    .toEqual(expect.arrayContaining(["stored-causal-preview", "causal-review-dismissal", "stored-workspace-command"]))
  await expect(page.getByRole("region", { name: "Workspace change review" })).toContainText(fixture.dependentHash)
  expect(fixture.rawBytes.length).toBeGreaterThan(0)
})
