import { expect, test, type Page } from "./support/coverage"
import { approveRustyForFixture } from "./support/identityRustyFixture"
import { createJobSearchWorkspace, ensureJobSearchWorkspace, addJobSearchLead as addLead } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"

type PublicProfile = { identity: { personId: string }; device: { deviceId: string; publicKey: string } }

async function profile(page: Page): Promise<PublicProfile> {
  return page.evaluate(async () => {
    const raw = await (await import("/src/localDb.ts")).readLocal("tincanban.local_profile.v1")
    if (!raw) throw new Error("Local identity profile was not saved")
    return JSON.parse(raw) as PublicProfile
  })
}

type PageFailure = { label: string; event: "crash" } | { label: string; event: "pageerror"; name: string }

type ReconnectDiagnostic = {
  label: string
  event: "workspace.frame.rejected" | "mesh.rusty.inventory.failed"
  workspaceId?: string
  peerId?: string
  reason?: string
  entityType?: string
  entityId?: string
  operation?: string
  phase?: string
  errorName?: string
  errorMessage?: string
}

type RustyHttpFailure = { label: string; method: string; path: string; status: number; message?: string }

function logPageFailure(page: Page, label: string, failures: PageFailure[]) {
  page.on("crash", () => {
    const failure = { label, event: "crash" } as const
    failures.push(failure)
    console.error(`[owner-reconnect.page] ${JSON.stringify(failure)}`)
  })
  page.on("pageerror", error => {
    const failure = { label, event: "pageerror", name: error.name } as const
    failures.push(failure)
    console.error(`[owner-reconnect.page] ${JSON.stringify(failure)}`)
  })
}

function captureReconnectDiagnostics(
  page: Page,
  label: string,
  events: ReconnectDiagnostic[],
  rustyOrigin: string | undefined,
  rustyFailures: RustyHttpFailure[],
  pendingRustyResponses: Promise<void>[],
) {
  page.on("console", message => {
    const match = message.text().match(/\[tincanban\.mesh\]\s+(\{.*\})/)
    if (!match) return
    let record: Record<string, unknown>
    try { record = JSON.parse(match[1]) as Record<string, unknown> }
    catch { return }
    const event = record.event
    if (event !== "workspace.frame.rejected" && event !== "mesh.rusty.inventory.failed") return
    const diagnostic: ReconnectDiagnostic = {
      label,
      event,
      ...(typeof record.workspaceId === "string" ? { workspaceId: record.workspaceId } : {}),
      ...(typeof record.peerId === "string" ? { peerId: record.peerId } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      ...(typeof record.entityType === "string" ? { entityType: record.entityType } : {}),
      ...(typeof record.entityId === "string" ? { entityId: record.entityId } : {}),
      ...(typeof record.operation === "string" ? { operation: record.operation } : {}),
      ...(typeof record.phase === "string" ? { phase: record.phase } : {}),
    }
    if (record.error && typeof record.error === "object") {
      const error = record.error as Record<string, unknown>
      if (typeof error.name === "string") diagnostic.errorName = error.name
      if (typeof error.message === "string") diagnostic.errorMessage = error.message.slice(0, 240)
    }
    events.push(diagnostic)
    console.error(`[owner-reconnect.diagnostic] ${JSON.stringify(diagnostic)}`)
  })

  if (!rustyOrigin) return
  page.on("response", response => {
    const pending = (async () => {
      const url = new URL(response.url())
      const request = response.request()
      if (url.origin !== rustyOrigin || request.method() !== "GET" ||
          !/^\/v2\/scopes\/[^/]+\/objects$/.test(url.pathname) || response.status() < 400) return
      const failure: RustyHttpFailure = {
        label,
        method: request.method(),
        path: `${url.pathname}${url.search}`,
        status: response.status(),
      }
      try {
        const body: unknown = await response.json()
        if (body && typeof body === "object" && "message" in body && typeof body.message === "string") {
          failure.message = body.message.slice(0, 240)
        }
      } catch { /* Keep status and path when the error response is not JSON. */ }
      rustyFailures.push(failure)
      console.error(`[owner-reconnect.rusty-http] ${JSON.stringify(failure)}`)
    })()
    pendingRustyResponses.push(pending)
  })
}

async function enrollDevice(hostPage: Page, recipient: Page) {
  await hostPage.getByRole("button", { name: "Sync", exact: true }).click()
  const host = hostPage.getByRole("dialog", { name: "Device sync" })
  await host.getByRole("button", { name: "Add someone", exact: true }).click()
  await host.getByRole("button", { name: "Add my device", exact: true }).click()
  await recipient.goto(await host.getByLabel("Pairing link").inputValue())
  const join = recipient.getByRole("dialog", { name: "Device sync" })
  await join.getByRole("button", { name: "Add this device", exact: true }).waitFor({ state: "visible" })
  if (await join.getByRole("checkbox", { name: /Replace this device.s identity/ }).count()) {
    await join.getByRole("checkbox", { name: /Replace this device.s identity/ }).check()
  }
  await join.getByRole("button", { name: "Add this device", exact: true }).click()
  await host.getByRole("button", { name: "Approve device", exact: true }).click()
  await expect(join.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(host.getByText("Device enrolled", { exact: true })).toBeVisible({ timeout: 30_000 })
  await join.getByRole("button", { name: "Close", exact: true }).click()
  await host.getByRole("button", { name: "Close", exact: true }).click()
}

async function connectRusty(page: Page, origin: string) {
  await approveRustyForFixture(page, origin)
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const panel = page.getByRole("region", { name: "Rusty", exact: true })
  await panel.getByLabel("Address", { exact: true }).fill(origin)
  await panel.getByRole("button", { name: "Add Rusty", exact: true }).click()
  await expect(panel.locator(".rusty-connection").getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(panel.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled()
  await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
  return panel
}


async function localReconnectState(page: Page) {
  return page.evaluate(async () => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const { defaultStorage } = await import("/src/storage.ts")
    const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
    const profile = await bootstrapIdentity()
    const [root, workspaces, replicas] = await Promise.all([
      defaultStorage.loadPersonalRoot(), defaultStorage.listWorkspaces(), getReplicaConfigurations(profile.identity.personId),
    ])
    return {
      workspaceIds: workspaces.map(workspace => workspace.id).sort(),
      rootWorkspaceIds: Object.keys(root?.workspaces ?? {}).sort(),
      replicaWorkspaceIds: replicas.map(config => config.workspaceId).sort(),
    }
  })
}

async function participantReconnectSourceReady(page: Page, workspaceId: string): Promise<boolean> {
  return page.evaluate(async id => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
    const { peerStore } = await import("/src/sync/peerStore.ts")
    const profile = await bootstrapIdentity()
    const [configurations, credential, authority, stored] = await Promise.all([
      getReplicaConfigurations(profile.identity.personId), peerStore.getWorkspaceCredential(id), peerStore.getWorkspaceAuthority(id),
      (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(id),
    ])
    const config = configurations.find(value => value.workspaceId === id && !value.removalPending && value.boardAccess)
    const access = config?.boardAccess
    const payload = access?.authorization.payload
    const grant = payload?.workspaceGrant ?? credential?.localGrant
    return Boolean(config && access?.mode === "write" && access.certificates.length && access.principalGrant && payload?.readTokenHash && payload.workspaceGrant &&
      payload?.workspaceId === id && payload.ownerPersonId === credential?.ownerPersonId &&
      payload.connection.scopeId === config.scopeId && payload.connection.origin === config.origin &&
      payload.connection.servicePublicKey === config.servicePublicKey && config.writeToken && config.readToken && config.contentKey &&
      grant?.payload.workspaceId === id && grant.payload.personId === profile.identity.personId &&
      credential?.workspaceId === id && authority?.workspaceId === id && credential.ownerPersonId === authority.ownerPersonId &&
      stored?.doc.id === id && stored.doc.ownerPersonId === credential.ownerPersonId)
  }, workspaceId)
}

async function participantReconnectSourceReadyWithoutRusty(page: Page, workspaceId: string): Promise<boolean> {
  return page.evaluate(async id => {
    const { bootstrapIdentity } = await import("/src/domain/identity.ts")
    const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
    const { peerStore } = await import("/src/sync/peerStore.ts")
    const profile = await bootstrapIdentity()
    const [credential, authority, stored, configurations] = await Promise.all([
      peerStore.getWorkspaceCredential(id), peerStore.getWorkspaceAuthority(id), (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(id),
      getReplicaConfigurations(profile.identity.personId),
    ])
    return Boolean(credential && authority && stored?.doc.id === id && stored.doc.ownerPersonId === credential.ownerPersonId &&
      authority.workspaceId === id && authority.ownerPersonId === credential.ownerPersonId &&
      credential.localGrant?.payload.workspaceId === id && credential.localGrant.payload.personId === profile.identity.personId &&
      !configurations.some(config => config.workspaceId === id))
  }, workspaceId)
}

async function observeParticipantMirrorReceipts(page: Page, scopeId: string) {
  await page.evaluate(scope => {
    type MirrorWrite = { type: string; id: string; changeHashes?: string[] }
    const uploads = new Map<string, string[]>()
    const confirmed = new Set<string>()
    Object.defineProperty(window, "confirmedReconnectChanges", { value: confirmed })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message: unknown, ...args: unknown[]) {
      const { id, request } = message as { id?: number; request?: { kind?: string; config?: string; action?: string } }
      if (request?.kind === "workspace-engine" && request.config && request.action && JSON.parse(request.config).mirror?.scopeId === scope) {
        const event = JSON.parse(request.action).event as { type?: string; id?: string } | undefined
        if (event?.type === "tickMirror" || event?.type === "mirrorStored") {
          const receive = (reply: MessageEvent<{ id: number; result?: string }>) => {
            if (reply.data.id !== id) return
            this.removeEventListener("message", receive)
            if (typeof reply.data.result !== "string") return
            if (event.type === "mirrorStored" && event.id) {
              for (const hash of uploads.get(event.id) ?? []) confirmed.add(hash)
            } else {
              const { effects } = JSON.parse(reply.data.result) as { effects: MirrorWrite[] }
              for (const effect of effects) {
                if (effect.type === "putObject" && effect.changeHashes) uploads.set(effect.id, effect.changeHashes)
              }
            }
          }
          this.addEventListener("message", receive)
        }
      }
      return Reflect.apply(post, this, [message, ...args])
    }
  }, scopeId)
  return () => page.evaluate(() => [...(window as Window & { confirmedReconnectChanges: Set<string> }).confirmedReconnectChanges])
}

for (const withRusty of [true, false]) {
const storageDescription = withRusty ? "with Rusty storage" : "without Rusty storage"
test(`Given a participant copy and a current owner Identity device ${storageDescription}, when owner reconnect is offered, then wrong identities write nothing and the owner restores the same board`, async ({ page, browser, baseURL }) => {
  test.setTimeout(180_000)
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  const initialOwner = await profile(page)
  const rusty = withRusty ? await startRustyService(
    { identity: initialOwner.identity, allowedControllerDeviceIds: [initialOwner.device.deviceId] }, baseURL!) : undefined
  const ownerDeviceContext = await browser.newContext()
  const wrongOwnerContext = await browser.newContext()
  const participantContext = await browser.newContext()
  const ownerDevice = await ownerDeviceContext.newPage()
  const wrongOwner = await wrongOwnerContext.newPage()
  const participant = await participantContext.newPage()
  const pageFailures: PageFailure[] = []
  const reconnectDiagnostics: ReconnectDiagnostic[] = []
  const rustyHttpFailures: RustyHttpFailure[] = []
  const pendingRustyResponses: Promise<void>[] = []
  const fixtureDevices: Record<string, { personId: string; deviceId: string }> = {}
  logPageFailure(page, "original-owner", pageFailures)
  logPageFailure(ownerDevice, "returning-owner-device", pageFailures)
  logPageFailure(wrongOwner, "wrong-identity", pageFailures)
  logPageFailure(participant, "retained-participant", pageFailures)
  captureReconnectDiagnostics(page, "original-owner", reconnectDiagnostics, rusty?.origin, rustyHttpFailures, pendingRustyResponses)
  captureReconnectDiagnostics(ownerDevice, "returning-owner-device", reconnectDiagnostics, rusty?.origin, rustyHttpFailures, pendingRustyResponses)
  captureReconnectDiagnostics(wrongOwner, "wrong-identity", reconnectDiagnostics, rusty?.origin, rustyHttpFailures, pendingRustyResponses)
  captureReconnectDiagnostics(participant, "retained-participant", reconnectDiagnostics, rusty?.origin, rustyHttpFailures, pendingRustyResponses)
  let wrongOwnerContextClosed = false
  let originalWorkspaceId: string | undefined
  try {
    // Reconnecting a board does not approve storage for the whole private Identity catalog.
    // Both owner devices retain the service approval issued before enrollment.
    if (rusty) await approveRustyForFixture(page, rusty.origin)
    // Enroll this current owner Identity device before creating the board to reconnect.
    // It has the active Identity authority but no local copy of that later board.
    await enrollDevice(page, ownerDevice)
    const initialOwnerProfile = await profile(page)
    const returningOwnerProfile = await profile(ownerDevice)
    fixtureDevices["initial-owner"] = { personId: initialOwnerProfile.identity.personId, deviceId: initialOwnerProfile.device.deviceId }
    fixtureDevices["returning-owner-device"] = { personId: returningOwnerProfile.identity.personId, deviceId: returningOwnerProfile.device.deviceId }
    await ownerDevice.goto("about:blank")
    await createJobSearchWorkspace(page, "Original board")
    originalWorkspaceId = await page.evaluate(async () =>
      (await import("/src/test/stateFixture.ts")).useTincanban().activeWorkspace.id)
    await addLead(page, "Owner restored")
    if (rusty) await connectRusty(page, rusty.origin)

    await participant.goto("/")
    await ensureJobSearchWorkspace(participant)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const host = page.getByRole("dialog", { name: "Device sync" })
    await host.getByRole("button", { name: "Add someone", exact: true }).click()
    await host.getByRole("button", { name: "Generate link", exact: true }).click()
    await participant.goto(await host.getByLabel("Pairing link").inputValue())
    const join = participant.getByRole("dialog", { name: "Device sync" })
    await join.getByRole("button", { name: "Accept and join", exact: true }).click()
    await page.getByLabel("Participant role").selectOption("editor")
    await page.getByRole("button", { name: "Approve access", exact: true }).click()
    await expect(join.getByText("Connected to Original board", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(participant.getByRole("button", { name: "Open Owner restored — Engineer" })).toBeVisible({ timeout: 30_000 })
    const participantProfile = await profile(participant)
    fixtureDevices["retained-participant"] = { personId: participantProfile.identity.personId, deviceId: participantProfile.device.deviceId }
    const sourceReady = () => withRusty
      ? participantReconnectSourceReady(participant, originalWorkspaceId)
      : participantReconnectSourceReadyWithoutRusty(participant, originalWorkspaceId)
    await expect.poll(sourceReady, { message: "Participant has a retained board copy ready for owner reconnect", timeout: 30_000 }).toBe(true)
    await join.getByRole("button", { name: "Close", exact: true }).first().click()
    await host.getByRole("button", { name: "Close", exact: true }).first().click()
    await page.close()

    await participant.getByRole("button", { name: "Sync", exact: true }).click()
    const participantSync = participant.getByRole("dialog", { name: "Device sync" })
    await participantSync.getByRole("button", { name: "Connect owner device", exact: true }).click()
    const returnLink = await participantSync.getByLabel("Pairing link", { exact: true }).inputValue()

    await wrongOwner.goto("/")
    await ensureJobSearchWorkspace(wrongOwner)
    const wrongOwnerProfile = await profile(wrongOwner)
    fixtureDevices["wrong-identity"] = { personId: wrongOwnerProfile.identity.personId, deviceId: wrongOwnerProfile.device.deviceId }
    const wrongOwnerBefore = await localReconnectState(wrongOwner)
    const participantBeforeWrongOwner = await localReconnectState(participant)
    await wrongOwner.goto(returnLink)
    const wrongOwnerSync = wrongOwner.getByRole("dialog", { name: "Device sync" })
    await expect(wrongOwnerSync.getByRole("alert")).toContainText(/owner|Identity/i, { timeout: 30_000 })
    await expect.poll(() => localReconnectState(wrongOwner)).toEqual(wrongOwnerBefore)
    await expect.poll(() => localReconnectState(participant)).toEqual(participantBeforeWrongOwner)
    await wrongOwnerContext.close()
    wrongOwnerContextClosed = true

    await ownerDevice.goto(baseURL!)
    const ownerBeforeChallenge = await localReconnectState(ownerDevice)
    await ownerDevice.goto(returnLink)
    const ownerSync = ownerDevice.getByRole("dialog", { name: "Device sync" })
    await expect(ownerSync.getByText("Sync your existing board", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => localReconnectState(ownerDevice)).toEqual(ownerBeforeChallenge)
    await expect.poll(() => ownerDevice.evaluate(async workspaceId => {
      const { defaultStorage } = await import("/src/storage.ts")
      return (await defaultStorage.listWorkspaces()).some(workspace => workspace.id === workspaceId)
    }, originalWorkspaceId)).toBe(false)
    await ownerSync.getByRole("button", { name: "Continue", exact: true }).click()

    await expect(ownerDevice.getByRole("region", { name: "Original board", exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(ownerDevice.getByRole("button", { name: "Open Owner restored — Engineer" })).toBeVisible()
    const restored = await ownerDevice.evaluate(async workspaceId => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { defaultStorage } = await import("/src/storage.ts")
      const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
      const profile = await bootstrapIdentity()
      const [root, workspaces] = await Promise.all([defaultStorage.loadPersonalRoot(), defaultStorage.listWorkspaces()])
      const stored = await (await import("/e2e/support/nativeDocument.ts")).readFixtureWorkspace(workspaceId)
      const replicas = await getReplicaConfigurations(profile.identity.personId)
      return {
        ids: workspaces.filter(workspace => workspace.id === workspaceId).map(workspace => workspace.id),
        rootReference: root?.workspaces[workspaceId],
        ownerPersonId: stored?.doc.ownerPersonId,
        currentPersonId: profile.identity.personId,
        ownerConfigCount: replicas.filter(config => config.workspaceId === workspaceId && !config.boardAccess).length,
      }
    }, originalWorkspaceId)
    expect(restored).toMatchObject({ ids: [originalWorkspaceId],
      rootReference: { workspaceId: originalWorkspaceId, documentId: originalWorkspaceId, forgotten: false },
      ownerPersonId: restored.currentPersonId, ownerConfigCount: withRusty ? 1 : 0 })

    await ownerDevice.reload()
    await expect(ownerDevice.getByRole("region", { name: "Original board", exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(ownerDevice.getByRole("button", { name: "Open Owner restored — Engineer" })).toBeVisible({ timeout: 30_000 })
    await ownerDevice.getByRole("button", { name: "Sync", exact: true }).click()
    const ownerSyncAfterReload = ownerDevice.getByRole("dialog", { name: "Device sync" })
    await expect(ownerDevice.getByRole("img", { name: "Workspace role: owner", exact: true })).toBeVisible()
    const ownerMemberRole = ownerSyncAfterReload.locator(".mesh-member").filter({ hasText: /· You/ }).locator(".mesh-member-role")
    await expect(ownerMemberRole).toHaveText("owner")
    if (rusty) {
      const ownerRustyPanel = ownerDevice.getByRole("region", { name: "Rusty", exact: true })
      const ownerBoardStatus = ownerRustyPanel.locator(".rusty-connection").getByRole("status")
      await expect(ownerBoardStatus).toHaveText("Synced", { timeout: 30_000 })
      await ownerRustyPanel.getByRole("button", { name: "Sync now", exact: true }).click()
      await expect(ownerBoardStatus).toHaveText("Synced", { timeout: 30_000 })
    }
    await ownerSyncAfterReload.getByRole("button", { name: "Close", exact: true }).click()

    await addLead(ownerDevice, "Owner sync after reconnect")
    await expect(participant.getByRole("button", { name: "Open Owner sync after reconnect — Engineer" }))
      .toBeVisible({ timeout: 30_000 })

    if (rusty) {
      const ownerWorkspaceUrl = ownerDevice.url()
      const participantWorkspaceUrl = participant.url()
      const scopeId = await participant.evaluate(async ({ workspaceId, personId }) => {
        const { getReplicaConfigurations } = await import("/src/sync/privateReplicaRepository.ts")
        const scope = (await getReplicaConfigurations(personId)).find(config =>
          config.workspaceId === workspaceId && config.boardAccess?.mode === "write" && !config.removalPending)
        if (!scope) throw new Error("Participant has no writable Rusty scope for the restored board")
        return scope.scopeId
      }, { workspaceId: originalWorkspaceId, personId: participantProfile.identity.personId })
      await ownerDevice.goto("about:blank")
      const confirmed = await observeParticipantMirrorReceipts(participant, scopeId)
      await addLead(participant, "Ray sync after owner offline")
      const savedHeads = await participant.evaluate(async workspaceId => {
        const { readFixtureWorkspace } = await import("/e2e/support/nativeDocument.ts")
        return (await readFixtureWorkspace(workspaceId))?.heads ?? []
      }, originalWorkspaceId)
      expect(savedHeads.length).toBeGreaterThan(0)
      await participant.getByRole("button", { name: "Sync", exact: true }).click()
      await participant.getByRole("region", { name: "Rusty", exact: true })
        .getByRole("button", { name: "Sync now", exact: true }).click()
      await expect.poll(confirmed, { timeout: 30_000 }).toEqual(expect.arrayContaining(savedHeads))
      await participant.goto("about:blank")

      await ownerDevice.goto(ownerWorkspaceUrl)
      await expect(ownerDevice.getByRole("region", { name: "Original board", exact: true })).toBeVisible({ timeout: 30_000 })
      await ownerDevice.getByRole("button", { name: "Sync", exact: true }).click()
      const returningOwnerSync = ownerDevice.getByRole("dialog", { name: "Device sync" })
      await ownerDevice.getByRole("region", { name: "Rusty", exact: true })
        .getByRole("button", { name: "Sync now", exact: true }).click()
      await expect(ownerDevice.getByRole("button", { name: "Open Ray sync after owner offline — Engineer" }))
        .toBeVisible({ timeout: 30_000 })
      await returningOwnerSync.getByRole("button", { name: "Close", exact: true }).click()
      await participant.goto(participantWorkspaceUrl)
    }

    await participant.getByRole("button", { name: "Sync", exact: true }).click()
    const memberRole = participant.getByRole("dialog", { name: "Device sync" })
      .locator(".mesh-member").filter({ hasText: /· You/ }).locator(".mesh-member-role")
    await expect(memberRole).toHaveText("editor")
    const returningOwnerDeviceId = fixtureDevices["returning-owner-device"]?.deviceId
    expect(returningOwnerDeviceId).toBeTruthy()
    expect(reconnectDiagnostics.filter(diagnostic =>
      diagnostic.label === "retained-participant" && diagnostic.event === "workspace.frame.rejected" &&
      diagnostic.peerId === returningOwnerDeviceId,
    )).toEqual([])
  } finally {
    await participantContext.close()
    if (!wrongOwnerContextClosed) await wrongOwnerContext.close()
    await ownerDeviceContext.close()
    if (rusty) await rusty.close()
    await Promise.allSettled(pendingRustyResponses)
    await test.info().attach("owner-reconnect-targeted-diagnostics.json", {
      body: Buffer.from(JSON.stringify({ withRusty, workspaceId: originalWorkspaceId, fixtureDevices,
        events: reconnectDiagnostics, rustyHttpFailures }, null, 2)),
      contentType: "application/json",
    })
  }
  expect(pageFailures).toEqual([])
})
}
