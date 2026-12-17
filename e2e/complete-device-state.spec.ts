import { expect, type Page } from "./support/coverage"
import { launchRelayBrowser, newRelayContext, relayTest as test } from "./support/irohRelay"
import { ensureJobSearchWorkspace } from "./support/workspaces"
import { startRustyService } from "./support/rustyService"
import { approveRustyForFixture } from "./support/identityRustyFixture"

type PublicProfile = { identity: { personId: string }; device: { deviceId: string; publicKey: string; displayName: string } }

async function profile(page: Page): Promise<PublicProfile> {
  return page.evaluate(async () => {
    const raw = await (await import("/src/localDb.ts")).readLocal("tincanban.local_profile.v1")
    if (!raw) throw new Error("Local identity profile was not saved")
    return JSON.parse(raw) as PublicProfile
  })
}

async function profileSyncDiagnostic(page: Page, expectedPhoto: string | null, origin: string) {
  return page.evaluate(async ({ expectedPhoto, origin }) => {
    const { defaultStorage } = await import("/src/storage.ts")
    const { readLocal } = await import("/src/localDb.ts")
    const { getIdentityReplicaConfigurations, getPrivateReplicaProgress } = await import("/src/app/rusty/privateReplicaRepository.ts")
    const { readIdentityStateRevision } = await import("/src/identityStateRevision.ts")
    const local = await readLocal("tincanban.local_profile.v1")
    const identity = local ? JSON.parse(local).identity : null
    const root = await defaultStorage.loadPersonalRoot()
    const configs = identity ? await getIdentityReplicaConfigurations(identity.personId) : []
    const config = configs.find(value => value.origin === origin)
    const progress = config && identity ? await getPrivateReplicaProgress(identity.personId, config) : undefined
    const hash = async (value: string | undefined) => value ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))))
      .map(byte => byte.toString(16).padStart(2, "0")).join("") : null
    const revision = await readIdentityStateRevision()
    const profileState = root?.profileState
    const row = [...document.querySelectorAll(".rusty-server")]
      .find(element => element.querySelector(".technical-value")?.textContent?.trim() === origin)
    const safeText = (value: string) => value.replace(/https?:\/\/[^\s"']+/g, "[url]")
      .replace(/[A-Za-z0-9_-]{43,}/g, "[opaque]").slice(0, 500)
    return {
      path: location.pathname,
      matchingPerson: Boolean(identity && root?.identity.personId === identity.personId),
      profileRevision: revision,
      profileOperationCount: profileState?.operations.length ?? null,
      profileStateHash: await hash(profileState ? JSON.stringify(profileState) : undefined),
      photoHash: await hash(root?.photo?.avatarData ?? undefined),
      photoMatchesLatest: root?.photo?.avatarData === expectedPhoto,
      identityReplicaCount: configs.length,
      deliveryStatus: row?.querySelector(".reading-explanation")?.textContent?.trim() ?? "missing",
      deliveryError: safeText(row?.querySelector('[role="alert"]')?.textContent ?? ""),
      alerts: [...document.querySelectorAll('[role="alert"]')].map(element => safeText(element.textContent ?? "")).filter(Boolean).slice(0, 12),
      replica: progress ? { cursor: progress.cursor, acknowledgedRevision: progress.uploadedRevision ?? null,
        acknowledgedCurrentRevision: progress.uploadedRevision === revision, hasReceipt: Boolean(progress.lastUploaded), pending: Boolean(progress.pending) } : null,
    }
  }, { expectedPhoto, origin })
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
  const boardConnection = panel.locator(".rusty-connection").first()
  await expect(boardConnection.getByText("Synced", { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(panel.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled()
  return panel
}

test("Given an enrolled device without Rusty, when its peer connects and synchronizes, then it receives private credentials but keeps local progress", async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000)
  const browser = await launchRelayBrowser(process.platform === "darwin" ? playwright.webkit : playwright.chromium)
  const context = await newRelayContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const phone = await context.newPage()
  const ingressFailures: string[] = []
  for (const browserPage of [page, phone]) browserPage.on("console", message => {
    if (/Mesh stream concurrency limit exceeded|Pairing header missing or too large/.test(message.text())) ingressFailures.push(message.text())
  })
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  const hostProfile = await profile(page)
  const rusty = await startRustyService({ identity: hostProfile.identity, allowedControllerDeviceIds: [hostProfile.device.deviceId] }, baseURL!)
  try {
    await enrollDevice(page, phone)
    await phone.goto("about:blank")
    const hostPanel = await connectRusty(page, rusty.origin)
    const issuedCapability = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const { updateRustyManagementPolicy } = await import("/src/app/rusty/rustyManagementClient.ts")
      const { RustyManagementRepository } = await import("/src/app/rusty/rustyManagementRepository.ts")
      const profile = await bootstrapIdentity()
      const config = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.origin === origin)
      if (!config) throw new Error("Rusty connection missing after successful enrollment")
      const binding = { origin, servicePublicKey: config.servicePublicKey, resourceKind: "scope" as const, resourceId: config.scopeId }
      await updateRustyManagementPolicy(binding, profile, { operations: ["management.update", "scope.policy"], revokedDeviceIds: [] })
      return (await new RustyManagementRepository(profile.identity.personId).read(binding))?.capability
    }, rusty.origin)
    expect(issuedCapability).toBeTruthy()
    const hostState = await page.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const { inventoryRustyObjects } = await import("/@id/@meta-uber/mesh-replication")
      const { workspaceSyncAccess } = await import("/src/app/rusty/workspaceSyncAccess.ts")
      const profile = await bootstrapIdentity()
      const config = (await getReplicaConfigurations(profile.identity.personId)).find(value => value.origin === origin)!
      const access = await workspaceSyncAccess({ getCurrentProfile: () => profile }, config, () => {})
      const inventory = await access.run(() => inventoryRustyObjects(config, 0, access.rusty.fetch))
      return { cursor: inventory.cursor, scopeId: config.scopeId, servicePublicKey: config.servicePublicKey }
    }, rusty.origin)
    expect(hostState.cursor).toBeGreaterThan(0)
    // Hold the recipient's Rusty traffic so only the transferred portable configuration is observed.
    await phone.route(`${rusty.origin}/**`, route => route.abort())
    await phone.goto(baseURL!)
    await phone.getByRole("button", { name: "Menu", exact: true }).click()
    await phone.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(phone.getByRole("dialog").getByText("Devices connected", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => phone.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const profile = await bootstrapIdentity()
      return (await getReplicaConfigurations(profile.identity.personId)).some(value => value.origin === origin)
    }, rusty.origin)).toBe(true)
    const received = await phone.evaluate(async ({ origin, scopeId, servicePublicKey }) => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const { RustyManagementRepository } = await import("/src/app/rusty/rustyManagementRepository.ts")
      const profile = await bootstrapIdentity()
      const configs = await getReplicaConfigurations(profile.identity.personId)
      const config = configs.find(value => value.origin === origin)
      if (!config) return { count: configs.length, hasConfig: false }
      const capability = await new RustyManagementRepository(profile.identity.personId).read({ origin, servicePublicKey,
        resourceKind: "scope", resourceId: scopeId })
      return { count: configs.length, hasConfig: true, hasPrivateCredentials: Boolean(config.readToken && config.writeToken && config.contentKey),
        cursor: config.cursor, lastUploaded: config.lastUploaded, capability: capability?.capability }
    }, { origin: rusty.origin, scopeId: hostState.scopeId, servicePublicKey: hostState.servicePublicKey })
    expect(received.count).toBe(1)
    expect(received).toMatchObject({ hasConfig: true, hasPrivateCredentials: true, cursor: 0, lastUploaded: "" })
    expect(received.capability).toEqual(issuedCapability)
    const inventory = phone.waitForRequest(request => {
      const url = new URL(request.url())
      return url.origin === rusty.origin && url.pathname === `/v2/scopes/${hostState.scopeId}/objects` && url.searchParams.has("after")
    })
    await phone.unroute(`${rusty.origin}/**`)
    await phone.getByRole("button", { name: "Sync now", exact: true }).click()
    expect(new URL((await inventory).url()).searchParams.get("after")).toBe("0")
    expect(ingressFailures).toEqual([])
    await expect(hostPanel.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled()
  } finally {
    await context.close(); await browser.close(); await rusty.close()
  }
})

test("Given an acknowledged profile photo update, when the source closes and the enrolled device cold-starts, then the latest saved photo wins", async ({ page, playwright, baseURL }, testInfo) => {
  test.setTimeout(120_000)
  const requestedPhoneBrowser = process.env.IDENTITY_E2E_PHONE_BROWSER
  if (requestedPhoneBrowser && requestedPhoneBrowser !== "chromium" && requestedPhoneBrowser !== "webkit") {
    throw new Error("IDENTITY_E2E_PHONE_BROWSER must be chromium or webkit")
  }
  const mobileBrowser = await launchRelayBrowser(requestedPhoneBrowser === "chromium" ? playwright.chromium : requestedPhoneBrowser === "webkit" ? playwright.webkit :
    process.platform === "darwin" ? playwright.webkit : playwright.chromium)
  const context = await newRelayContext(mobileBrowser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const phone = await context.newPage()
  const phoneConsoleErrors: string[] = []
  const identityRequests: Array<{ method: string; path: string; status?: number }> = []
  const safeDiagnosticText = (value: string) => value.replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(/[A-Za-z0-9_-]{43,}/g, "[opaque]").slice(0, 500)
  phone.on("console", message => {
    if (message.type() === "error") phoneConsoleErrors.push(safeDiagnosticText(message.text()))
  })
  phone.on("pageerror", error => phoneConsoleErrors.push(`${error.name}: ${safeDiagnosticText(error.message)}`))
  let latestSource: string | null = null
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  const hostProfile = await profile(page)
  const rusty = await startRustyService({ identity: hostProfile.identity, allowedControllerDeviceIds: [hostProfile.device.deviceId] }, baseURL!)
  let releaseIdentityRead = () => {}
  try {
    await enrollDevice(page, phone)
    await phone.goto("about:blank")
    const panel = await connectRusty(page, rusty.origin)
    // Receive the private connection while its source is still online, then
    // isolate the phone before the new photo exists so the cold read uses Rusty.
    await phone.goto(baseURL!)
    await expect.poll(() => phone.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getIdentityReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const current = await bootstrapIdentity()
      return (await getIdentityReplicaConfigurations(current.identity.personId))
        .some(config => config.origin === origin)
    }, rusty.origin), { timeout: 30_000 }).toBe(true)
    const identityScopeId = await phone.evaluate(async origin => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { getIdentityReplicaConfigurations } = await import("/src/app/rusty/privateReplicaRepository.ts")
      const current = await bootstrapIdentity()
      const config = (await getIdentityReplicaConfigurations(current.identity.personId))
        .find(config => config.origin === origin)
      if (!config) throw new Error("Private Identity connection was not received")
      return config.scopeId
    }, rusty.origin)
    await phone.goto("about:blank")
    await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByLabel("Name", { exact: true }).fill("Latest owner profile")
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 128
      const context = canvas.getContext("2d")!
      context.fillStyle = "#7c3aed"; context.fillRect(0, 0, 128, 128)
      return canvas.toDataURL("image/png").split(",")[1]!
    })
    await page.getByLabel("Choose photo").setInputFiles({ name: "profile.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") })
    await page.getByRole("dialog", { name: "Crop profile photo" }).getByRole("button", { name: "Use photo", exact: true }).click()
    await page.getByRole("button", { name: "Save profile", exact: true }).click()
    await expect(page.getByRole("status").filter({ hasText: "Profile saved." })).toBeVisible()
    latestSource = await page.getByRole("img", { name: "Your profile photo" }).getAttribute("src")
    if (!latestSource) throw new Error("Saved profile photo is missing")
    await page.getByRole("button", { name: "Dismiss", exact: true }).click()
    await page.getByRole("button", { name: "Sync", exact: true }).click()

    await panel.getByRole("button", { name: "Sync now", exact: true }).click()
    await expect(panel.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled()
    const acknowledgedSourceState = await profileSyncDiagnostic(page, latestSource, rusty.origin)
    await testInfo.attach("source-identity-acknowledgment.json", { body: JSON.stringify(acknowledgedSourceState), contentType: "application/json" })
    await page.goto("about:blank")
    // Workspace projection may arrive while its private Identity read is pending.
    const identityReadGate = new Promise<void>(resolve => { releaseIdentityRead = resolve })
    let blockedIdentityReads = 0
    await phone.route(`${rusty.origin}/v2/scopes/${identityScopeId}/objects**`, async route => {
      if (route.request().method() === "GET") {
        blockedIdentityReads++
        await identityReadGate
      }
      await route.continue()
    })
    phone.on("request", request => {
      if (request.url().startsWith(`${rusty.origin}/v2/scopes/${identityScopeId}/objects`)) {
        identityRequests.push({ method: request.method(), path: "/v2/scopes/[identity-scope]/objects" })
      }
    })
    phone.on("response", response => {
      if (response.url().startsWith(`${rusty.origin}/v2/scopes/${identityScopeId}/objects`)) {
        const request = response.request()
        const item = [...identityRequests].reverse().find(value => value.method === request.method() && value.status === undefined)
        if (item) item.status = response.status()
        else identityRequests.push({ method: request.method(), path: "/v2/scopes/[identity-scope]/objects", status: response.status() })
      }
    })
    await phone.goto(baseURL!)
    await phone.getByRole("button", { name: "Menu", exact: true }).click()
    await phone.getByRole("button", { name: "Sync", exact: true }).click()
    await expect(phone.locator(".mesh-member .participant-avatar-photo")).toHaveAttribute("src", latestSource!, { timeout: 30_000 })
    const savedProfile = () => phone.evaluate(async () => {
      const { defaultStorage } = await import("/src/storage.ts")
      const saved = await defaultStorage.loadPersonalRoot()
      return { photo: saved?.photo?.avatarData, name: saved?.identity.displayName }
    })
    await expect.poll(() => blockedIdentityReads).toBeGreaterThan(0)
    expect((await savedProfile()).photo).not.toBe(latestSource)
    releaseIdentityRead()
    await expect.poll(savedProfile, { timeout: 30_000 })
      .toEqual({ photo: latestSource, name: "Latest owner profile" })
    await phone.reload()
    await expect.poll(savedProfile, { timeout: 30_000 })
      .toEqual({ photo: latestSource, name: "Latest owner profile" })
  } finally {
    releaseIdentityRead()
    await phone.unrouteAll({ behavior: "wait" })
    const phoneState = await profileSyncDiagnostic(phone, latestSource, rusty.origin)
      .catch(error => ({ snapshotError: safeDiagnosticText(String(error)) }))
    await testInfo.attach("phone-profile-diagnostic.json", { body: JSON.stringify({ phoneState, identityRequests, phoneConsoleErrors }), contentType: "application/json" })
    await context.close(); await mobileBrowser.close(); await rusty.close()
  }
})

test("Given an older recipient receives an owner-signed approval with an unknown required component, when enrollment starts, then preflight requires an upgrade before installation and saved identity stays intact", async ({ page, browser }) => {
  test.setTimeout(120_000)
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  const recipientContext = await newRelayContext(browser)
  const recipient = await recipientContext.newPage()
  try {
    await recipient.goto("/")
    await ensureJobSearchWorkspace(recipient)
    const recipientProfile = await profile(recipient)
    const approval = await page.evaluate(async target => {
      const { bootstrapIdentity, signEnvelope, toBase64Url } = await import("/src/domain/identity.ts")
      const { createDeviceEnrollmentInvite } = await import("/vendor/meta-mesh/packages/mesh-pairing/src/index.ts")
      const { createIdentityAuthorityView } = await import("/vendor/meta-mesh/packages/mesh-identity/src/index.ts")
      const { InvitationService } = await import("/src/app/peer/invitations.ts")
      const { enrollmentPayload } = await import("/src/app/identity/enrollment.ts")
      const { defaultStorage } = await import("/src/storage.ts")
      const { certHashDefault, defaultProofStore } = await import("/src/domain/proofs.ts")
      const { registerDeviceInRoot } = await import("/src/domain/personalRoot.ts")
      const { rootIdentityProfileState } = await import("/src/domain/identityProfileRoot.ts")
      const { mergeIdentityAuthorityView, requireIdentityAuthorityView } = await import("/src/app/identity/identityAuthorityStore.ts")
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const owner = await bootstrapIdentity()
      const invite = createDeviceEnrollmentInvite("fixture-enrollment-endpoint", "fixture-enrollment-secret", owner)
      const invitations = new InvitationService()
      await invitations.saveIssuedInvitation(invite)
      const claim = await invitations.claimInvitation(invite.invitationId, target.device.deviceId)
      if (!claim.ok) throw new Error(claim.error)
      const approved = await invitations.approveEnrollment(invite.invitationId, target.device, owner)
      if (!approved.ok) throw new Error(approved.error)
      const certificateHash = await certHashDefault(approved.certificate)
      await defaultProofStore.putCertificate(certificateHash, approved.certificate)
      const root = await defaultStorage.updatePersonalRootForIdentity(owner.identity.personId, current => {
        if (!current) throw new Error("Owner personal root unavailable")
        registerDeviceInRoot(current, { ...target.device, certificateHash, addedAt: new Date().toISOString() })
        return current
      })
      if (!root) throw new Error("Owner personal root unavailable")
      const currentAuthority = await requireIdentityAuthorityView(owner.identity.personId)
      const authority = await createIdentityAuthorityView(owner.identity,
        { certificates: [...currentAuthority.certificates, approved.certificate], revocations: currentAuthority.revocations },
        await rootIdentityProfileState(root))
      await mergeIdentityAuthorityView(authority)
      const workspaceId = useTincanban().activeWorkspace.id
      const workspaces = [{ id: workspaceId, title: "Enrollment fixture" }]
      const meshWorkspaces = [{ version: 1, workspaceId, ownerPersonId: owner.identity.personId,
        ownerPublicKey: owner.identity.publicKey, ownerCertificates: [owner.certificate],
        transportSecret: "A".repeat(43), epoch: 1, peers: [] }]
      const signed = await enrollmentPayload(invite, owner, approved.certificate, root, workspaces, workspaceId,
        meshWorkspaces, [])
      const raw = JSON.parse(new TextDecoder().decode(signed))
      raw.payload.deviceState.components.futureRequired = { schema: "future-required@2", required: true,
        value: { personId: owner.identity.personId } }
      const resigned = await signEnvelope(owner.privateKeys.devicePrivateKey, raw.payload, owner.device.deviceId)
      return { invite, bytes: toBase64Url(new TextEncoder().encode(JSON.stringify(resigned))) }
    }, recipientProfile)
    const before = await recipient.evaluate(async () => {
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      const current = await bootstrapIdentity()
      return { personId: current.identity.personId, deviceId: current.device.deviceId,
        profile: await (await import("/src/localDb.ts")).readLocal("tincanban.local_profile.v1"),
        workspaceId: useTincanban().activeWorkspace.id }
    })
    const outcome = await recipient.evaluate(async ({ invite, bytes }) => {
      const { fromBase64Url } = await import("/src/domain/identity.ts")
      const { preflightEnrollment, installEnrollment } = await import("/src/app/identity/enrollment.ts")
      const { bootstrapIdentity } = await import("/src/domain/identity.ts")
      const profile = await bootstrapIdentity()
      const encoded = fromBase64Url(bytes)
      let attemptedInstall = false, failure = ""
      try {
        const prepared = await preflightEnrollment(encoded, invite, profile)
        attemptedInstall = true
        await installEnrollment(prepared, profile, profile.identity.personId)
      } catch (error) { failure = error instanceof Error ? error.message : String(error) }
      const { useTincanban } = await import("/src/test/stateFixture.ts")
      return { attemptedInstall, failure, profile: await (await import("/src/localDb.ts")).readLocal("tincanban.local_profile.v1"),
        workspaceId: useTincanban().activeWorkspace.id }
    }, approval)
    expect(outcome.attemptedInstall).toBe(false)
    expect(outcome.failure).toMatch(/required component future-required@2/i)
    expect(outcome.profile).toBe(before.profile)
    expect(outcome.workspaceId).toBe(before.workspaceId)
    expect(before.personId).toBe(recipientProfile.identity.personId)
    expect(before.deviceId).toBe(recipientProfile.device.deviceId)
    await expect(recipient.getByLabel("Workspace role: owner")).toBeVisible()
  } finally { await recipientContext.close() }
})

test("Given another person is invited to the owner's board, when workspace state synchronizes, then owner's private Rusty configuration stays private", async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000)
  const guestContext = await newRelayContext(browser)
  const guest = await guestContext.newPage()
  await page.goto("/")
  await ensureJobSearchWorkspace(page)
  const owner = await profile(page)
  const rusty = await startRustyService({ identity: owner.identity, allowedControllerDeviceIds: [owner.device.deviceId] }, baseURL!)
  try {
    await connectRusty(page, rusty.origin)
    await page.getByRole("dialog", { name: "Device sync" }).getByRole("button", { name: "Close", exact: true }).click()
    await guest.goto("/")
    await ensureJobSearchWorkspace(guest)
    const guestBefore = await profile(guest)
    await page.getByRole("button", { name: "Sync", exact: true }).click()
    const host = page.getByRole("dialog", { name: "Device sync" })
    await host.getByRole("button", { name: "Add someone", exact: true }).click()
    await host.getByRole("button", { name: "Generate link", exact: true }).click()
    await guest.goto(await host.getByLabel("Pairing link").inputValue())
    const invitation = guest.getByRole("dialog", { name: "Device sync" })
    await invitation.getByRole("button", { name: "Accept and join", exact: true }).click()
    await host.getByRole("button", { name: "Approve access", exact: true }).click()
    await expect(invitation.getByText(/Connected to/)).toBeVisible({ timeout: 30_000 })
    const configCount = await guest.evaluate(async personId =>
      (await import("/src/app/rusty/privateReplicaRepository.ts")).getReplicaConfigurations(personId).then(configs => configs.length),
    guestBefore.identity.personId)
    expect(configCount).toBe(0)
    expect((await profile(guest)).identity.personId).toBe(guestBefore.identity.personId)
    const ownerConfigs = await page.evaluate(async personId =>
      (await import("/src/app/rusty/privateReplicaRepository.ts")).getReplicaConfigurations(personId), owner.identity.personId)
    expect(ownerConfigs.some(config => config.origin === rusty.origin)).toBe(true)
  } finally { await guestContext.close(); await rusty.close() }
})
