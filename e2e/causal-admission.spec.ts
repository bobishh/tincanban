import { expect, test } from "./support/coverage"

test("Given an offline editor change accepted before revocation, when the signed revocation arrives, then the projection retracts and review creates a new authorized change", async ({ page }) => {
  test.setTimeout(90_000)
  await page.addInitScript(() => {
    const jobs: string[] = []
    Object.assign(window, { causalReviewWorkerJobs: jobs })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const job = message as { id?: number; request?: { kind?: string; reviewChangeHash?: string } }
      const kind = job?.request?.kind
      const review = kind === "stored-workspace-command" && !!job.request?.reviewChangeHash
      if (kind === "stored-causal-preview" ||
          kind === "history-difference" || kind === "causal-review-dismissal" ||
          review || kind === "incoming-workspace-commit") jobs.push(kind!)
      const fixture = window as Window & { stopRemoteCausalWorker?: boolean; stopLocalCausalWorker?: boolean; loseLocalCommitReply?: boolean }
      if (kind === "incoming-workspace-commit" && fixture.stopRemoteCausalWorker) {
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
    const { createWorkspaceGrant, createWorkspaceDeviceRevocation } = await import("/vendor/meta-mesh/packages/mesh-workspace/src/index.ts")
    const { profileFromIdentitySeedForDevice } = await import("/vendor/meta-mesh/packages/mesh-identity/src/index.ts")
    const { canonicalizeJson, sha256Base64Url, signEnvelope } = await import("/src/domain/identity.ts")
    const { resolveSigningContext } = await import("/src/domain/signingContext.ts")
    const { exportAuthorizationBundle, prepareLocalChangeAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const { peerStore } = await import("/src/sync/peerStore.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    let stage = "initialize"
    try {

    const app = useTincanban()
    await app.whenReady()
    const owner = app.getCurrentProfile()!
    let base = app.getActiveDoc()!
    const column = Object.values(base.entities).find(entity => entity.kind === "column")!
    stage = "seed owner item"
    await app.executeCommandAsync({ kind: "createItem", parentId: column.id, title: "Baseline item" })
    base = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const item = Object.values(base.entities).find(entity => "title" in entity && entity.title === "Baseline item")!
    const originalTitle = base.title
    const editor = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(31), "Offline editor", new Uint8Array(32).fill(32))
    const grant = await createWorkspaceGrant(owner, base.id, editor.identity.personId, "editor", 1)
    const grantHash = await sha256Base64Url(new TextEncoder().encode(canonicalizeJson(grant)))
    // Automerge actor IDs are hex strings; device IDs are base64url hashes.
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
    const authorization = {
      signed: proof, publicKey: editor.identity.publicKey, certificates: [editor.certificate], grant,
      ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
    }
    const remoteBytes = A.save(command.value.newDoc)
    const bundle = await exportAuthorizationBundle(A.save(base), owner)
    stage = "accept pre-revocation editor change"
    await app.mergeAuthorizedWorkspace(base.id, remoteBytes, { ...bundle, records: [...bundle.records, authorization] })

    // A valid owner change depends on the editor's accepted change. It must
    // become dependency-pending when that parent is later quarantined.
    const ownerBranch = A.clone(command.value.newDoc, crypto.randomUUID().replaceAll("-", ""))
    const ownerCommand = await executeCommand(ownerBranch,
      { kind: "patchItem", entityId: item.id, body: "Owner follow-up waits for review" }, owner, owner.device.deviceId)
    if (!ownerCommand.ok) throw new Error(ownerCommand.error.message)
    const dependentHash = ownerCommand.value.receipt.changeHash
    const ownerProof = await prepareLocalChangeAuthorizations(ownerCommand.value.newDoc, owner, [dependentHash])
    const dependentBytes = A.save(ownerCommand.value.newDoc)
    const dependentBundle = await exportAuthorizationBundle(dependentBytes, owner)
    stage = "accept owner descendant before revocation"
    await app.mergeAuthorizedWorkspace(base.id, dependentBytes,
      { ...dependentBundle, records: [...dependentBundle.records, ...ownerProof] })

    stage = "sign owner revocation"
    const revocation = await createWorkspaceDeviceRevocation(owner, base.id, editor.identity.personId,
      editor.device.deviceId, A.getHeads(base), [owner.certificate])
    const authority = await peerStore.getWorkspaceAuthority(base.id)
    if (!authority) throw new Error("Owner workspace authority is missing")
    const catalog = (authority.catalog ?? {}) as { deviceRevocations?: unknown[] }
    stage = "persist owner revocation"
    await peerStore.putWorkspaceAuthority({ ...authority, updatedAt: new Date().toISOString(), catalog: {
      ...catalog, deviceRevocations: [...(catalog.deviceRevocations ?? []), { record: revocation.record, authority: revocation.authority }],
    } })

    // Re-run admission over the already persisted raw history using the newly
    // durable owner-signed frontier. This is the late-evidence arrival order.
    stage = "reclassify after revocation"
    await app.reclassifyWorkspace(base.id)
    const { WorkspaceStorage } = await import("/src/storage.ts")
    const storage = new WorkspaceStorage()
    const raw = await storage.loadCausalEvidence(base.id)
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
    const { WorkspaceStorage } = await import("/src/storage.ts")
    const evidence = await new WorkspaceStorage().loadCausalEvidence((await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id)
    if (!evidence) throw new Error("Causal evidence disappeared on reload")
    return { sameRawBytes: Array.from(evidence.bytes).join(",") === hash.rawBytes.join(","),
      decision: evidence.decisions.find(item => item.hash === hash.changeHash)?.status.type,
      dependentDecision: evidence.decisions.find(item => item.hash === hash.dependentHash)?.status.type }
  }, fixture)
  expect(afterReload).toEqual({ sameRawBytes: true, decision: "quarantined", dependentDecision: "pending" })
  await expect(reloadedReview.locator("li").filter({ hasText: fixture.changeHash })
    .getByRole("list", { name: "Draft field changes" })).toContainText("Offline editor draft")

  // A checkpoint from an older policy requires a new durable classification.
  // Unchanged current-policy reads no longer need a storage write at all.
  await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const storage = (await import("/src/storage.ts")).defaultStorage
    const A = await import("/@id/@automerge/automerge/slim")
    const doc = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const evidence = (await storage.loadCausalEvidence(doc.id))!
    evidence.admissionCheckpoint!.policy = "previous-policy"
    await storage.withWorkspaceTransaction(doc.id, transaction => transaction.commitWorkspace(doc, A.save(doc), [], undefined, evidence))
    ;(window as Window & { __TINCANBAN_INJECT_STORAGE_FAILURE__?: boolean }).__TINCANBAN_INJECT_STORAGE_FAILURE__ = true
  })
  const retryError = await page.evaluate(async id => {
    const { useTincanban } = await import("/src/test/stateFixture.ts")
    try { await useTincanban().reclassifyWorkspace(id); return "unexpected success" }
    catch (error) { return String(error) }
  }, fixture.workspaceId)
  expect(retryError).toMatch(/Storage failure injected/)
  await expect(page.getByRole("alert")).toContainText(/Access update pending|could not be reclassified/i)
  await page.evaluate(() => { delete (window as Window & { __TINCANBAN_INJECT_STORAGE_FAILURE__?: boolean }).__TINCANBAN_INJECT_STORAGE_FAILURE__ })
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
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { defaultStorage } = await import("/src/storage.ts")
    const { executeCommand } = await import("/src/domain/commands.ts")
    const { exportAuthorizationBundle, prepareLocalChangeAuthorizations } = await import("/src/sync/changeAuthorization.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const source = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const owner = app.getCurrentProfile()!
    const command = await executeCommand(source, { kind: "patchItem", entityId: fixture.itemId, body: "Fresh owner update" },
      owner, owner.device.deviceId)
    if (!command.ok) throw new Error(command.error.message)
    const { newDoc, receipt } = command.value
    try {
      const bytes = A.save(newDoc)
      const bundle = await exportAuthorizationBundle(bytes, owner)
      const records = await prepareLocalChangeAuthorizations(newDoc, owner, [receipt.changeHash])
      const packet = { ...bundle, records: [...bundle.records, ...records] }
      const receive = () => app.mergeAuthorizedWorkspace(fixture.workspaceId, bytes, packet)
      ;(window as Window & { stopRemoteCausalWorker?: boolean }).stopRemoteCausalWorker = true
      const failure = await receive().then(() => "", error => String(error))
      const unchanged = (await defaultStorage.loadCausalEvidence(fixture.workspaceId))!.decisions
        .every(change => change.hash !== receipt.changeHash)
      await receive()
      const evidence = (await defaultStorage.loadCausalEvidence(fixture.workspaceId))!
      const status = (hash: string) => evidence.decisions.find(change => change.hash === hash)?.status.type
      return { failure, unchanged, admitted: status(receipt.changeHash), rejected: status(fixture.changeHash), dependent: status(fixture.dependentHash),
        worker: (window as Window & { causalReviewWorkerJobs: string[] }).causalReviewWorkerJobs.includes("incoming-workspace-commit") }
    } finally { A.free(newDoc) }
  }, fixture)
  expect(received).toEqual({ failure: expect.stringContaining("Remote causal worker stopped"), unchanged: true,
    admitted: "admitted", rejected: "quarantined", dependent: "pending", worker: true })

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
    const { WorkspaceStorage } = await import("/src/storage.ts")
    const A = await import("/@id/@automerge/automerge/slim")
    const app = useTincanban()
    await app.whenReady()
    const doc = await (await import("/e2e/support/nativeDocument.ts")).readNativeFixtureDocument(app.activeWorkspace.id)
    const evidence = await new WorkspaceStorage().loadCausalEvidence(doc.id)
    if (!evidence) throw new Error("Missing causal evidence after review")
    const metadata = A.getChangesMetaSince(doc, []).map(change => ({ hash: change.hash, message: change.message }))
    const source = evidence.decisions.find(item => item.hash === hash.changeHash)
    const reviewChange = metadata.find(change => {
      try { return (JSON.parse(change.message ?? "") as { sourceChangeHash?: string }).sourceChangeHash === hash.changeHash }
      catch { return false }
    })
    return { sourceStatus: source?.status.type, reviewHash: reviewChange?.hash,
      reviewCount: evidence.resolvedReviews?.filter(review => review.sourceHash === hash.changeHash).length,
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
