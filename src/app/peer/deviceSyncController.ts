import { ownedWorkspaceIds } from "../identity/deviceManagementActions"
import { computed, ref, type Ref } from "vue"
import { parseInvitation, type ScopedInvitation } from "@meta-uber/mesh-pairing"
import { irohTransport } from "./irohTransport"
import { deriveTranscriptAuthCode } from "./invitations"
import { bootstrapIdentity, type LocalProfile } from "../../domain/identity"
import { canReconnectDevice, reconnectWorkspaceDevice, showWorkspaceJoinStep } from "./deviceReconnection"
import type { SyncNode, SyncTransport } from "./transport"
import type { WorkspaceSyncStore } from "./workspaceSyncStore"
import { workspaceSessionActions, type LiveWorkspaceSync } from "./workspaceSetLive"
import { createDeviceSyncState, resetPairingDialog, userMessage } from "./deviceSyncState"
import type { selectDeviceEnrollment } from "../identity/deviceSyncEnrollment"
import { requestDeviceEnrollmentLazily, selectDeviceEnrollmentLazily, lazyIdentityPeerRecovery } from "../identity/lazyDeviceEnrollment"
import { WorkspaceAdmissionFailure } from "../../runtime/workspaceAdmissionFailure"
import type { WorkspaceHostContext } from "./deviceSyncHost"
import { createKeeperOperations } from "../keeper/keeperOperations"
import type { KeeperDiscovery } from "../keeper/keeperDiscovery"
import { connectWorkspaceJoin, isWorkspacePairingLocation, reportWorkspaceJoinFailure, savedWorkspaceInvite } from "./workspaceJoinBrowserView"
import { clearPairingLocation, copyInviteLink } from "./deviceSyncInviteView"
import { meshTrace } from "../../diagnostics/meshTrace"
import { createDeviceSyncJoinApproval } from "./deviceSyncJoinApproval"
import { AuthorityFingerprintTracker } from "../../runtime/authorityFingerprint"
import { createDeviceSyncOwnerReconnect, type OwnerReconnectAdapter } from "../identity/deviceSyncOwnerReconnect"
export type DeviceSyncOptions = {
  workspaceStore?: WorkspaceSyncStore
  origin: () => string
  transport?: SyncTransport
  availableWorkspaces?: Ref<{ id: string; title: string }[]>
  activeWorkspaceId?: () => string
  localDeviceId?: Readonly<Ref<string>>
  displayName?: () => string
  identityChanged?: () => Promise<void>
  workspaceOwner?: (id: string) => Promise<string>
  ownerReconnect?: OwnerReconnectAdapter
}

export function createDeviceSyncController(options: DeviceSyncOptions) { return new DeviceSyncController(options).api() }

export class DeviceSyncController {
  private readonly state = createDeviceSyncState()
  private readonly joinApproval = createDeviceSyncJoinApproval(this.state)
  private readonly workspaceStore?: WorkspaceSyncStore
  private readonly origin: () => string
  private readonly transport: SyncTransport
  private readonly availableWorkspaces: Ref<{ id: string; title: string }[]>
  private readonly activeWorkspaceId?: () => string
  private readonly workspaceOwner?: (id: string) => Promise<string>
  private readonly localDeviceId: Readonly<Ref<string>>
  private readonly displayName?: () => string
  private readonly identityChanged?: () => Promise<void>
  private readonly ownerReconnectFlow: ReturnType<typeof createDeviceSyncOwnerReconnect>
  private readonly markNetworkOnline = () => {
    this.state.networkOnline.value = true
    if (this.reconnectWanted && !this.liveSession && !this.openingSession) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
      void this.startWorkspaceConnection().catch(error => { this.state.meshDiagnostic.value = userMessage(error, "Workspace reconnect failed") })
    }
  }
  private readonly markNetworkOffline = () => { this.state.networkOnline.value = false }
  private node: SyncNode | undefined
  private liveSession: LiveWorkspaceSync | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectWanted = false
  private openingSession: Promise<void> | undefined
  private run = 0
  private wakeRetry: (() => void) | undefined
  private approveResolve: ((approved: boolean) => void) | undefined
  private readonly identityPeerRecovery: ReturnType<typeof lazyIdentityPeerRecovery>
  private readonly authorityFingerprint = new AuthorityFingerprintTracker(); private readonly keeperOperations = createKeeperOperations()

  constructor(options: DeviceSyncOptions) {
    this.localDeviceId = options.localDeviceId ?? ref("")
    this.workspaceStore = options.workspaceStore && { ...options.workspaceStore }
    this.origin = options.origin; this.transport = options.transport ?? irohTransport
    this.availableWorkspaces = options.availableWorkspaces ?? ref([]); this.activeWorkspaceId = options.activeWorkspaceId
    this.workspaceOwner = options.workspaceOwner; this.displayName = options.displayName; this.identityChanged = options.identityChanged
    this.identityPeerRecovery = lazyIdentityPeerRecovery(() => this.enrollmentContext(), async () => {
      await (await import("../../iroh")).initializePolicyBrowserRuntime()
    }, {
      endpoint: () => this.liveSession ? this.node?.endpointId : undefined,
      start: async () => { if (this.reconnectWanted) await this.startWorkspaceConnection() },
    })
    this.ownerReconnectFlow = createDeviceSyncOwnerReconnect({ state: this.state, origin: this.origin,
      availableWorkspaces: this.availableWorkspaces, activeWorkspaceId: this.activeWorkspaceId, workspaceOwner: this.workspaceOwner,
      store: () => this.workspaceStore, getProfile: () => this.getProfile(), adapter: options.ownerReconnect,
      nextRun: () => this.liveSession ? this.run : ++this.run, currentRun: () => this.run, ensureWorkspaceConnection: async () => {
        const run = this.run
        const assertActive = () => { if (this.run !== run) throw new Error("Owner reconnect was cancelled") }
        const { createOwnerReconnectPort } = await import("./ownerReconnectPort")
        return createOwnerReconnectPort({ getProfile: () => this.getProfile(), assertActive, ensureNode: async () => {
          if (this.node) return this.node
          const node = await (await import("./persistentNode")).startPersistentNode(this.transport)
          try { assertActive() } catch (error) { await node.close("Owner reconnect cancelled"); throw error }
          this.node = node
          return node
        } })
      } })
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.markNetworkOnline)
      window.addEventListener("offline", this.markNetworkOffline)
    }
  }

  private async getOwnedWorkspaceIds() {
    return ownedWorkspaceIds(this.availableWorkspaces.value, this.workspaceOwner, (await this.getProfile()).identity.personId,
      (workspace, error) => {
        const detail = error instanceof Error ? error.message : String(error)
        this.state.meshDiagnostic.value = `Workspace ${workspace.title ?? workspace.id} (${workspace.id}) unavailable: ${detail}`
      })
  }

  private async stopNode(reason: string) {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.approveResolve?.(false)
    this.approveResolve = undefined
    this.joinApproval.cancelPending()
    const session = this.liveSession
    this.liveSession = undefined
    this.state.directLive.value = false
    this.state.liveWorkspaceIds.value = []
    const current = this.node
    this.node = undefined
    await session?.close().catch(error => {
      meshTrace("live.session.cleanup.failed", { reason: userMessage(error, "Session cleanup failed") }, "warn")
    })
    await current?.close(reason).catch(() => {})
  }

  private attachLiveSession(session: LiveWorkspaceSync, run: number) {
    meshTrace("peer.session.attach", { run, currentRun: this.run, workspaces: this.state.selectedWorkspaceIds.value })
    if (run !== this.run) { void session.close(); return }
    const previous = this.liveSession
    this.liveSession = session
    if (previous && previous !== session) void previous.close()
    this.state.directLive.value = true
    this.state.liveWorkspaceIds.value = [...this.state.selectedWorkspaceIds.value]
    void session.done.catch(error => {
      if (this.liveSession !== session) return
      this.state.meshDiagnostic.value = userMessage(error, "Workspace session failed")
      if (error instanceof WorkspaceAdmissionFailure) {
        this.state.error.value = error.message
        this.state.step.value = "error"
      }
    }).then(async () => {
      if (this.liveSession !== session) return
      this.detachLiveSession(session)
      if (this.run !== run || !this.node) return
      this.node = undefined
      await session.close().catch(error => {
        meshTrace("live.session.cleanup.failed", { reason: userMessage(error, "Session cleanup failed") }, "warn")
      })
      if (this.run === run) this.reconnectTimer = setTimeout(() => { void this.startWorkspaceConnection().catch(error => {
        this.state.meshDiagnostic.value = userMessage(error, "Workspace reconnect failed")
      }) }, 1000)
    })
  }

  private detachLiveSession(session: LiveWorkspaceSync) {
    meshTrace("peer.session.detach", { current: this.liveSession === session, run: this.run })
    if (this.liveSession !== session) return
    this.liveSession = undefined
    this.state.directLive.value = false
    this.state.liveWorkspaceIds.value = []
  }

  private async startWorkspaceConnection(node?: SyncNode) {
    this.reconnectWanted = true
    this.state.isEnabled.value = true
    if (this.liveSession || this.openingSession) return this.openingSession
    const invite = this.state.parsedInvite.value
    const step = this.state.step.value
    const joinFinished = invite?.kind === "workspace-join" && (step === "workspace-guest-done" || step === "error")
    if (!node && this.state.isOpen.value && invite && !joinFinished &&
        !["enroll-guest-done", "enroll-host-done", "members"].includes(step)) return
    const run = node ? this.run : ++this.run
    const assertActive = () => { if (this.run !== run) throw new Error("Workspace session was replaced") }
    const opening = (async () => {
      const { openWorkspacePeerSession } = await import("./workspacePeerRuntime")
      const opened = await openWorkspacePeerSession({ transport: this.transport, state: this.state, workspaceStore: this.workspaceStore,
        availableWorkspaceIds: this.availableWorkspaces.value.map(item => item.id), getProfile: () => this.getProfile(), assertActive, node })
      if (!opened) {
        if (node) throw new Error("Workspace listener is unavailable after enrollment")
        return
      }
      if (this.run !== run) { await opened.session.close(); return }
      this.node = opened.node
      this.attachLiveSession(opened.session, run)
      this.state.liveWorkspaceIds.value = opened.workspaceIds
    })()
    this.openingSession = opening
    try { await opening } finally { if (this.openingSession === opening) this.openingSession = undefined }
  }

  private async stopLiveSync() {
    this.reconnectWanted = false
    this.state.isEnabled.value = false
    this.run += 1
    await this.stopNode("Workspace sync stopped")
  }

  private async ensureWorkspaceConnection() {
    await (await import("../../iroh")).initializePolicyBrowserRuntime()
  }

  private async pauseWorkspaceConnection() {
    await this.stopNode("Workspace sync paused")
  }

  private async handoffDirectNode(reason: string) {
    const node = this.node
    if (!node) throw new Error(`Workspace listener is unavailable: ${reason}`)
    await this.startWorkspaceConnection(node)
  }

  private async shutdown() {
    this.reconnectWanted = false
    this.state.isEnabled.value = false
    this.run += 1
    this.wakeRetry?.(); await this.ownerReconnectFlow?.close()
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.markNetworkOnline)
      window.removeEventListener("offline", this.markNetworkOffline)
    }
    await this.identityPeerRecovery.close(true);
    await this.stopNode("Page closed")
  }

  private async leaveMesh(keepCopy: boolean) {
    const workspaceId = this.activeWorkspaceId?.()
    if (!workspaceId) throw new Error("No active workspace")
    if (!keepCopy && this.state.revokedWorkspaceIds.value.includes(workspaceId)) return
    await this.leaveWorkspace(workspaceId, keepCopy)
  }

  private async leaveWorkspace(workspaceId: string, keepCopy = true) {
    const session = this.liveSession
    if (!session?.leaveWorkspace) throw new Error("Workspace peer session is unavailable")
    await session.leaveWorkspace(workspaceId, keepCopy)
    const { reconcile } = await import("../../statePersistence")
    const { defaultStorage } = await import("../../storage")
    await reconcile(defaultStorage, true, workspaceId)
    this.state.directLive.value = false
    this.state.liveWorkspaceIds.value = this.state.liveWorkspaceIds.value.filter(id => id !== workspaceId)
    this.state.meshLiveWorkspaceIds.value = this.state.meshLiveWorkspaceIds.value.filter(id => id !== workspaceId)
    this.state.meshPeers.value = this.state.meshPeers.value.filter(peer => peer.workspaceId !== workspaceId)
    this.state.revokedWorkspaceIds.value = [...new Set([...this.state.revokedWorkspaceIds.value, workspaceId])]
    this.state.meshDiagnostic.value = ""
    this.state.ownershipRevision.value += 1
    this.state.step.value = "members"
  }

  private keeperOperationOptions() {
    return { getProfile: () => this.getProfile(), workspaces: this.availableWorkspaces.value,
      workspaceOwner: this.workspaceOwner, activeWorkspaceId: this.activeWorkspaceId?.(),
      mesh: async () => this.liveSession?.keeper, peers: () => this.state.meshPeers.value,
      changed: () => { this.state.ownershipRevision.value += 1 } }
  }

  private async close() {
    if (this.liveSession) {
      resetPairingDialog(this.state)
      return
    }
    this.run += 1
    this.wakeRetry?.(); await this.ownerReconnectFlow?.close()
    resetPairingDialog(this.state)
    await this.stopNode("Pairing closed")
  }

  private async dismiss() {
    if (this.state.step.value.startsWith("owner-reconnect-") || this.state.step.value === "error") { clearPairingLocation(); await this.close(); return }
    this.state.isOpen.value = false
  }

  private open() {
    if (["workspace-reconnecting", "workspace-guest-waiting", "enroll-host-preparing", "enroll-host", "enroll-host-pending", "enroll-guest-waiting", "enroll-syncing"].includes(this.state.step.value)) {
      this.state.isOpen.value = true
      return
    }
    this.state.isOpen.value = true
    this.state.step.value = "members"
    this.state.error.value = ""
    this.state.copyNotice.value = ""
    this.state.localUserAgent.value = typeof navigator !== "undefined" ? navigator.userAgent : ""
    this.selectActiveWorkspace()
  }

  private selectActiveWorkspace() {
    const active = this.activeWorkspaceId?.() || this.availableWorkspaces.value[0]?.id
    this.state.selectedWorkspaceIds.value = active ? [active] : []
    this.state.selectedWorkspaceId.value = active ?? ""
  }

  private async getProfile(): Promise<LocalProfile> {
    const profile = await bootstrapIdentity("My Device")
    this.state.canRenewDevice.value = Boolean(profile.privateKeys.identityPrivateKey)
    this.state.localUserAgent.value = typeof navigator !== "undefined" ? navigator.userAgent : ""
    return profile
  }

  private enrollmentContext(): Parameters<typeof selectDeviceEnrollment>[0] {
    return {
      state: this.state, workspaceStore: this.workspaceStore, availableWorkspaces: this.availableWorkspaces.value,
      activeWorkspaceId: this.activeWorkspaceId, workspaceOwner: this.workspaceOwner, origin: this.origin,
      transport: this.transport, getProfile: () => this.getProfile(), nextRun: () => ++this.run,
      currentRun: () => this.run, pauseMesh: () => this.pauseWorkspaceConnection(), stopNode: reason => this.stopNode(reason),
      setNode: node => { this.node = node }, handoffNode: reason => this.handoffDirectNode(reason),
      identityChanged: this.identityChanged, waitToReconnect: milliseconds => this.waitToReconnect(milliseconds),
      setApprovalResolver: resolve => { this.approveResolve = resolve }, denyPendingApproval: () => this.approveResolve?.(false),
    }
  }

  private selectSyncWorkspace() {
    this.state.step.value = "workspace-select"
    if (this.availableWorkspaces.value.length && this.state.selectedWorkspaceIds.value.length === 0) this.state.selectedWorkspaceIds.value = [this.availableWorkspaces.value[0].id]
  }

  private async generateWorkspaceInvite() {
    const run = this.run
    const { generateWorkspaceInvite } = await import("./deviceSyncHost")
    if (this.run !== run) return
    await generateWorkspaceInvite(this.workspaceHostContext())
  }

  private workspaceHostContext(): WorkspaceHostContext {
    return {
      state: this.state, workspaceStore: this.workspaceStore, availableWorkspaces: this.availableWorkspaces.value,
      origin: this.origin, transport: this.transport, getProfile: () => this.getProfile(), nextRun: () => ++this.run,
      currentRun: () => this.run,
      setNode: node => { this.node = node },
      attachLiveSession: (session, run) => this.attachLiveSession(session, run),
      waitForJoinDecision: (personId, name, ownerConnection) => this.joinApproval.waitForJoinDecision(personId, name, ownerConnection),
    }
  }

  private approveEnrollment() {
    if (this.state.step.value !== "enroll-host-pending") return
    this.approveResolve?.(true)
    this.approveResolve = undefined
  }

  private declineEnrollment() {
    this.approveResolve?.(false)
    this.approveResolve = undefined
  }

  private async prepareJoin(rawInvite: string) {
    await this.close()
    this.state.isOpen.value = true
    try {
      const saved = savedWorkspaceInvite(rawInvite)
      if (saved && await this.reopenSavedWorkspace(saved)) return
      const invite = parseInvitation(rawInvite)
      if (invite.kind === "device-enrollment") await import("../../diagnostics/enrollmentDiagnostics")
        .then(module => module.captureEnrollmentDiagnosticContext(invite, rawInvite))
      this.state.parsedInvite.value = invite
      await this.showInviteStep(invite)
    } catch (err) {
      this.state.step.value = "error"
      this.state.error.value = userMessage(err, "This pairing link is invalid.")
    }
  }

  private async reopenSavedWorkspace(invite: Extract<ScopedInvitation, { kind: "workspace-join" }>) {
    const ids = invite.workspaces.map(item => item.id)
    const local = ids.every(id => this.availableWorkspaces.value.some(item => item.id === id))
    if (!local) return false
    const { peerStore } = await import("./peerStore")
    const { assertPeerAuthorityCurrent } = await import("./workspacePeerAuthorityFence")
    const { isDeviceRevoked } = await import("./workspaceConnectionState")
    const profile = await this.getProfile()
    const known = (await Promise.all(ids.map(async id => {
      try {
        await assertPeerAuthorityCurrent(id)
        const credential = await peerStore.getWorkspaceCredential(id)
        if (credential?.ownerPersonId !== invite.issuerPersonId) return false
        if (!isDeviceRevoked(credential, profile.identity.personId, profile.device.deviceId)) return true
        this.state.revokedWorkspaceIds.value = [...new Set([...this.state.revokedWorkspaceIds.value, id])]
        return false
      } catch { return false }
    }))).every(Boolean)
    if (!known) return false
    await this.workspaceStore?.activate(ids[0]!)
    clearPairingLocation()
    this.state.isOpen.value = false
    return true
  }

  private async showInviteStep(invite: ScopedInvitation) {
    if (invite.kind === "owner-reconnect") return this.ownerReconnectFlow.connect(invite)
    if (invite.kind === "device-enrollment") {
      const profile = await this.getProfile()
      this.state.replacementPersonId.value = undefined
      this.state.enrollmentConflict.value = profile.identity.personId === invite.issuerPersonId ? null : {
        currentPersonId: profile.identity.personId, currentName: profile.identity.displayName, targetPersonId: invite.issuerPersonId,
      }
      this.state.step.value = "enroll-guest"
      this.state.authCode.value = await deriveTranscriptAuthCode(invite.secret, invite.invitationId, invite.issuerPublicKey)
      return
    }
    if (invite.kind !== "workspace-join") return
    await showWorkspaceJoinStep(this.state, invite, this.availableWorkspaces.value.map(workspace => workspace.id),
      async () => this.state.revokedWorkspaceIds.value)
  }

  private async waitToReconnect(milliseconds: number) {
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        window.removeEventListener("online", finish)
        if (this.wakeRetry === finish) this.wakeRetry = undefined
        resolve()
      }
      const timer = setTimeout(finish, milliseconds)
      this.wakeRetry = finish
      window.addEventListener("online", finish, { once: true })
    })
  }

  private async acceptWorkspaceJoin() {
    const invite = this.state.parsedInvite.value
    if (!invite || invite.kind !== "workspace-join" || this.state.step.value === "workspace-guest-waiting") return
    const run = ++this.run
    const previousOpening = this.openingSession
    let resumePrevious = Boolean(this.liveSession || previousOpening)
    if (resumePrevious) this.reconnectWanted = true
    this.state.step.value = "workspace-guest-waiting"
    this.state.error.value = ""
    try {
      if (!this.workspaceStore) throw new Error("Workspace sync is unavailable.")
      if (Date.parse(invite.expiresAt) <= Date.now()) throw new Error("This invitation has expired.")
      if (!resumePrevious) {
        const { peerStore } = await import("./peerStore")
        const credentials = await peerStore.listWorkspaceCredentials()
        resumePrevious = credentials.some(credential => this.availableWorkspaces.value.some(workspace => workspace.id === credential.workspaceId))
        if (resumePrevious) this.reconnectWanted = true
      }
      const assertCurrent = () => { if (this.run !== run) throw new Error("Workspace join was cancelled") }
      if (previousOpening) await previousOpening.catch(() => {})
      assertCurrent()
      if (resumePrevious) await this.stopNode("Preparing workspace invitation")
      assertCurrent()
      await this.joinWorkspaceSession(run, invite, this.workspaceStore)
    } catch (error) {
      reportWorkspaceJoinFailure(this.state, this.run, run, error)
    } finally {
      if (resumePrevious && this.reconnectWanted) await this.resumeAfterJoin(run)
    }
  }

  private async joinWorkspaceSession(run: number, invite: Extract<ScopedInvitation, { kind: "workspace-join" }>, workspaceStore: WorkspaceSyncStore) {
    const { state } = this
    await connectWorkspaceJoin({ state, workspaceStore, transport: this.transport,
      getProfile: () => this.getProfile(), displayName: this.displayName, currentRun: () => this.run,
      waitToReconnect: milliseconds => this.waitToReconnect(milliseconds), setNode: node => { this.node = node },
      getNode: () => this.node, setLiveSession: session => {
        if (session) this.attachLiveSession(session, run)
        else if (this.liveSession) this.detachLiveSession(this.liveSession)
      }, clearPairingLocation }, run, invite)
    if (this.run === run && state.step.value === "workspace-guest-done") {
      state.revokedWorkspaceIds.value = state.revokedWorkspaceIds.value.filter(id => !invite.workspaces.some(item => item.id === id))
      void this.identityPeerRecovery.start().catch(error => meshTrace("identity.peer-recovery.start.failed",
        { reason: userMessage(error, "Identity peer recovery unavailable") }, "warn"))
    }
  }

  private async resumeAfterJoin(run: number) {
    if (this.run === run && this.node) await this.stopNode("Resuming workspace sessions")
    if (!this.node && !this.liveSession && !this.openingSession) {
      await this.startWorkspaceConnection().catch(error => {
        this.state.meshDiagnostic.value = userMessage(error, "Workspace reconnect failed")
      })
    }
  }

  api() {
    const state = this.state
    return {
      isOpen: state.isOpen, isEnabled: state.isEnabled, pendingJoins: state.pendingJoins, decideJoin: this.joinApproval.decideJoin, ownerReconnectReview: state.ownerReconnectReview,
      isLive: state.isLive, isWorkspaceLive: (id: string) => (state.directLive.value && state.liveWorkspaceIds.value.includes(id)) || state.meshLiveWorkspaceIds.value.includes(id),
      isWorkspaceAccessRevoked: (id: string) => state.revokedWorkspaceIds.value.includes(id), meshPeers: state.meshPeers, meshDiagnostic: state.meshDiagnostic,
      networkOnline: state.networkOnline, meshSuccession: state.meshSuccession, localDeviceId: this.localDeviceId,
      localUserAgent: state.localUserAgent, ownershipRevision: state.ownershipRevision, step: state.step, phase: state.phase, title: state.title,
      canResetWorkspaceConnection: computed(() => Boolean(state.connectionConflict.value)),
      qrCode: state.qrCode, inviteUrl: state.inviteUrl, copyNotice: state.copyNotice, error: state.error, authCode: state.authCode,
      selectedWorkspaceId: state.selectedWorkspaceId, selectedWorkspaceIds: state.selectedWorkspaceIds, invitationWorkspaceTitle: state.invitationWorkspaceTitle,
      invitationWorkspaces: state.invitationWorkspaces, availableWorkspaces: this.availableWorkspaces, open: () => this.open(), selectSyncWorkspace: () => this.selectSyncWorkspace(), generateWorkspaceInvite: () => this.generateWorkspaceInvite(),
      startOwnerReconnect: () => this.ownerReconnectFlow.startHost(), approveOwnerReconnect: () => this.ownerReconnectFlow.approve(),
      cancelOwnerReconnect: async () => { await this.ownerReconnectFlow.cancel(); await this.dismiss() },
      approveEnrollment: () => this.approveEnrollment(), declineEnrollment: () => this.declineEnrollment(), enrollmentDeviceName: state.enrollmentDeviceName, enrollmentSameIdentity: state.enrollmentSameIdentity, enrollmentConflict: state.enrollmentConflict,
      enrollmentPersonId: computed(() => state.parsedInvite.value?.kind === "device-enrollment" ? state.parsedInvite.value.issuerPersonId : undefined), acceptWorkspaceJoin: () => this.acceptWorkspaceJoin(), prepareJoin: (raw: string) => this.prepareJoin(raw),
      canReconnectDevice: computed(() => canReconnectDevice(state)),
      ...workspaceSessionActions({
        state, activeWorkspaceId: this.activeWorkspaceId, availableWorkspaces: this.availableWorkspaces,
        getProfile: () => this.getProfile(),
        session: () => this.liveSession, currentRun: () => this.run,
      }),
      reconnectDevice: () => reconnectWorkspaceDevice({ state, stop: () => this.stopLiveSync(),
        identityChanged: this.identityChanged, refreshProfile: () => this.getProfile(), join: () => this.acceptWorkspaceJoin() }),
      selectSyncAll: () => selectDeviceEnrollmentLazily(() => this.enrollmentContext(), () => this.ensureWorkspaceConnection()),
      requestEnrollment: (replaceIdentity = false) => requestDeviceEnrollmentLazily(() => this.enrollmentContext(), () => this.ensureWorkspaceConnection(), replaceIdentity),
      joinFromLocation: (raw: string) => isWorkspacePairingLocation(raw, url => { void this.prepareJoin(url) }), startWorkspaceConnection: () => this.startWorkspaceConnection(), recoverIdentityWorkspaces: this.identityPeerRecovery.recover, stopLiveSync: () => this.stopLiveSync(), addOwnerWorkspace: async () => { await this.identityPeerRecovery.start() },
      shutdown: () => this.shutdown(),
      removeKeeper: (personId: string, discovery?: KeeperDiscovery, knownServiceDeviceIds?: string[]) =>
        this.keeperOperations.remove(personId, { ...this.keeperOperationOptions(), discovery, knownServiceDeviceIds }),
      updateKeeperSettings: (personId: string, futureBoards: boolean, removeWorkspaceIds: string[]) =>
        this.keeperOperations.updateSettings(personId, futureBoards, removeWorkspaceIds, this.keeperOperationOptions()),
      leaveMesh: (keepCopy = true) => this.leaveMesh(keepCopy),
      leaveWorkspace: (workspaceId: string) => this.leaveWorkspace(workspaceId), copyInvite: (target?: string) => copyInviteLink(state, target),
      close: () => this.close(), dismiss: () => this.dismiss(),
    }
  }
}
