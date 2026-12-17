import { computed, onScopeDispose, ref, watch, type Ref } from "vue"
import type { WorkspaceParticipant } from "./peer/workspaceParticipants"
import { replicationPresence, replicationSummary } from "./rusty/replicationHealth"
import type { BlindReplicationController } from "./blindReplication"
import type { WorkspaceRole } from "../domain/permissions"
import { describeUserAgent } from "../ui/deviceInfo"
import type { useDeviceSync } from "./peer/useDeviceSync"
import type { useWorkspaceChat } from "../chat/useWorkspaceChat"

type MeshContext = {
  activeWorkspace: { id: string }
  removeWorkspaceCopy: (workspaceId: string) => Promise<void>
  chat: ReturnType<typeof useWorkspaceChat>
  currentRole: Ref<WorkspaceRole>
  currentWorkspaceOwnerId: Ref<string>
  blindReplication: BlindReplicationController
  sync: ReturnType<typeof useDeviceSync>
}

const presenceLabels = {
  connected: "Mesh connected", reconnecting: "Mesh reconnecting", offline: "Mesh offline", empty: "Mesh empty",
} as const

function useMeshPresence({ activeWorkspace, sync, blindReplication }: MeshContext) {
  const activeMeshPeers = computed(() => sync.meshPeers.value.filter(peer =>
    peer.workspaceId === activeWorkspace.id && peer.deviceId !== sync.localDeviceId.value && !peer.revokedAt,
  ))
  const liveChannel = computed(() => sync.isWorkspaceLive(activeWorkspace.id) || activeMeshPeers.value.some(peer => peer.online))
  const devicePresence = ref<"connected" | "reconnecting" | "offline" | "empty">("empty")
  let offlineTimer: ReturnType<typeof setTimeout> | undefined
  watch([() => activeWorkspace.id, liveChannel, () => sync.isEnabled.value, () => sync.networkOnline.value,
    () => sync.isWorkspaceAccessRevoked(activeWorkspace.id), () => activeMeshPeers.value.length],
  ([workspaceId, connected, enabled, networkOnline, revoked, peerCount]) => {
    clearTimeout(offlineTimer)
    if (revoked) {
      devicePresence.value = "empty"
    } else if (networkOnline !== false && connected) {
      devicePresence.value = "connected"
    } else if (networkOnline === false || !enabled) {
      devicePresence.value = peerCount ? "offline" : "empty"
    } else if (peerCount) {
      devicePresence.value = "reconnecting"
      offlineTimer = setTimeout(() => {
        if (activeWorkspace.id === workspaceId && !liveChannel.value) devicePresence.value = "offline"
      }, 4_000)
    } else {
      devicePresence.value = "empty"
    }
  }, { immediate: true })
  onScopeDispose(() => clearTimeout(offlineTimer))
  const devicePresenceLabel = computed(() => sync.isWorkspaceAccessRevoked(activeWorkspace.id) ? "Not in mesh" : presenceLabels[devicePresence.value])
  const meshPresence = computed(() => sync.isWorkspaceAccessRevoked(activeWorkspace.id) ? "empty" : replicationPresence(devicePresence.value, blindReplication.configs.value,
    blindReplication.statuses.value, activeWorkspace.id, blindReplication.now.value, sync.networkOnline.value))
  const meshPresenceLabel = computed(() => {
    if (sync.isWorkspaceAccessRevoked(activeWorkspace.id)) return "Not in mesh"
    const rusty = replicationSummary(blindReplication.configs.value, blindReplication.statuses.value, activeWorkspace.id, blindReplication.now.value)
    if (!rusty) return devicePresenceLabel.value
    if (sync.networkOnline.value === false) return "Offline"
    if (devicePresence.value === "connected") return `Devices connected · ${rusty}`
    return meshPresence.value === "connected" ? `Connected via Rusty · ${rusty}` : rusty
  })
  const onlineWorkspaceDevices = computed(() => {
    const ids = new Set(sync.meshPeers.value.filter(peer => peer.workspaceId === activeWorkspace.id && !peer.revokedAt && peer.online)
      .map(peer => peer.deviceId))
    if (sync.localDeviceId.value) ids.add(sync.localDeviceId.value)
    return Math.max(1, ids.size)
  })
  return { devicePresence, meshPresence, meshPresenceLabel, onlineWorkspaceDevices }
}

export function useAppMesh(context: MeshContext) {
  const { activeWorkspace, chat, currentRole, currentWorkspaceOwnerId, sync } = context
  const { devicePresence, meshPresence, meshPresenceLabel, onlineWorkspaceDevices } = useMeshPresence(context)
  const participants = ref<WorkspaceParticipant[]>([])
  const admittedDevices = ref<Array<{ person: string; device: string }>>([])
  const membersVisible = computed(() => sync.isOpen.value && sync.step.value === "members")
  let participantWorkspace = ""
  let participantRead = 0
  async function refreshParticipants() {
    const workspaceId = activeWorkspace.id
    const read = ++participantRead
    if (participantWorkspace !== workspaceId) { participants.value = []; admittedDevices.value = []; participantWorkspace = workspaceId }
    if (!membersVisible.value) return
    try {
      const { readWorkspaceParticipants } = await import("./peer/workspaceParticipants")
      const people = await readWorkspaceParticipants(workspaceId)
      const devices = currentRole.value === "owner" && typeof sync.admittedDevices === "function"
        ? (await Promise.all(people.filter(person => person.role !== "owner")
          .map(person => sync.admittedDevices(workspaceId, person.personId).catch(() => [])))).flat()
        : []
      if (read === participantRead && activeWorkspace.id === workspaceId) {
        participants.value = people
        admittedDevices.value = devices
      }
    } catch { /* Presence cannot confer membership when durable access is unavailable. */ }
  }
  watch([() => activeWorkspace.id, membersVisible,
    () => sync.meshPeers.value.filter(peer => peer.workspaceId === activeWorkspace.id)
      .map(peer => `${peer.personId}:${peer.role}:${peer.revokedAt ?? ""}`).sort().join("|"),
    () => chat.members.value.map(person => person.personId).sort().join("|"), currentWorkspaceOwnerId, currentRole], () => { void refreshParticipants() }, { immediate: true })
  onScopeDispose(() => { participantRead++ })
  const revokingPeer = ref("")
  const peerAccessError = ref("")
  const accessStatus = ref<{ workspaceId: string; personId: string; pending: boolean }>()
  const peerAccessStatus = computed(() => {
    const status = accessStatus.value
    if (!status || status.workspaceId !== activeWorkspace.id) return ""
    const name = chat.members.value.find(member => member.personId === status.personId)?.name ?? status.personId.slice(0, 12)
    return status.pending ? `Access issued to ${name}. Delivery is pending for their devices.` : `Access delivered to ${name}'s devices.`
  })
  const meshMembers = computed(() => {
    const peers = sync.meshPeers.value.filter(peer => peer.workspaceId === activeWorkspace.id && !peer.revokedAt)
    const selfId = chat.personId.value
    const personIds = new Set([...peers.map(peer => peer.personId), ...participants.value.map(person => person.personId)])
    if (selfId) personIds.add(selfId)
    return [...personIds].map(personId => createMeshMember(personId, peers, selfId, sync, chat, currentWorkspaceOwnerId.value, currentRole.value,
      devicePresence.value === "reconnecting", participants.value.find(person => person.personId === personId)?.role ?? "visitor",
      admittedDevices.value.filter(device => device.person === personId).map(device => device.device)))
      .sort((a, b) => Number(b.self) - Number(a.self) || Number(b.role === "owner") - Number(a.role === "owner") || a.name.localeCompare(b.name))
  })
  const activeSuccession = computed(() => sync.meshSuccession.value.find(item => item.workspaceId === activeWorkspace.id))
  const successionVotesForSelf = computed(() => activeSuccession.value?.votes.filter(vote => vote.candidatePersonId === chat.personId.value).length ?? 0)
  const canClaimSuccession = computed(() => currentRole.value === "editor" && Boolean(activeSuccession.value) && !activeSuccession.value!.conflicted &&
    (activeSuccession.value!.successorPersonId === chat.personId.value || (!activeSuccession.value!.successorPersonId && successionVotesForSelf.value >= activeSuccession.value!.quorum)))
  const transferringOwnership = ref("")
  const leavingMesh = ref(false)

  async function transferWorkspaceOwnership(personId: string) {
    if (transferringOwnership.value) return
    transferringOwnership.value = personId
    peerAccessError.value = ""
    try { await sync.transferOwnership(personId) }
    catch (error) { peerAccessError.value = error instanceof Error ? error.message : "Could not transfer ownership" }
    finally { transferringOwnership.value = "" }
  }
  const meshAction = (action: () => Promise<void>, message: string) => async () => {
    peerAccessError.value = ""
    try { await action() }
    catch (error) { peerAccessError.value = error instanceof Error ? error.message : message }
  }
  async function updateWorkspacePeerAccess(personId: string, promote: boolean) {
    const workspaceId = activeWorkspace.id
    peerAccessError.value = ""
    accessStatus.value = undefined
    try {
      const result = await (promote ? sync.promotePeer(personId) : sync.renewPeerAccess(personId))
      if (activeWorkspace.id === workspaceId) {
        accessStatus.value = { workspaceId, personId, pending: result.pending }
        await refreshParticipants()
      }
    } catch (error) {
      if (activeWorkspace.id === workspaceId) peerAccessError.value = error instanceof Error ? error.message : "Could not update member access"
    }
  }
  const renewWorkspacePeerAccess = (personId: string) => updateWorkspacePeerAccess(personId, false)
  const promoteWorkspacePeer = (personId: string) => updateWorkspacePeerAccess(personId, true)
  async function leaveWorkspaceMesh(keepCopy = true) {
    if (leavingMesh.value) return
    leavingMesh.value = true
    peerAccessError.value = ""
    const workspaceId = activeWorkspace.id
    try { await sync.leaveMesh(keepCopy)
      if (!keepCopy) { await context.removeWorkspaceCopy(workspaceId); await sync.dismiss() }
    } catch (error) { peerAccessError.value = error instanceof Error ? error.message : "Could not leave mesh" }
    finally { leavingMesh.value = false }
  }
  const claimWorkspaceSuccession = meshAction(() => sync.claimSuccession(), "Could not claim ownership")
  const setWorkspaceSuccessor = (personId: string | null) => meshAction(() => sync.setSuccessor(personId), "Could not set successor")()
  const voteForWorkspaceSuccessor = (personId: string) => meshAction(() => sync.voteForSuccessor(personId), "Could not record vote")()
  async function revokeWorkspacePeer(personId: string) {
    if (revokingPeer.value) return
    revokingPeer.value = personId
    peerAccessError.value = ""
    try { await sync.revokePeer(personId) }
    catch (error) { peerAccessError.value = error instanceof Error ? error.message : "Could not revoke access" }
    finally { revokingPeer.value = "" }
  }
  return { renewWorkspacePeerAccess, promoteWorkspacePeer, devicePresence, meshPresence, meshPresenceLabel, onlineWorkspaceDevices, revokingPeer, peerAccessError, peerAccessStatus, meshMembers, activeSuccession, canClaimSuccession, transferringOwnership, leavingMesh, transferWorkspaceOwnership, leaveWorkspaceMesh, setWorkspaceSuccessor, voteForWorkspaceSuccessor, claimWorkspaceSuccession, revokeWorkspacePeer }
}

function createMeshMember(personId: string, peers: ReturnType<typeof useDeviceSync>["meshPeers"]["value"], selfId: string, sync: ReturnType<typeof useDeviceSync>, chat: ReturnType<typeof useWorkspaceChat>, ownerId: string, currentRole: WorkspaceRole, reconnecting: boolean, retainedRole: "owner" | "editor" | "visitor", admittedDevices: string[]) {
  const devices = peers.filter(peer => peer.personId === personId)
  const self = personId === selfId
  const pendingRemote = reconnecting && !self
  const localUserAgent = sync.localUserAgent.value || undefined
  const deviceList = devices.map(peer => ({
    deviceId: peer.deviceId, name: peer.deviceName || `Device ${peer.deviceId.slice(0, 6)}`,
    online: peer.online || (self && peer.deviceId === sync.localDeviceId.value),
    reconnecting: awaitingRemote(pendingRemote, peer.online), lastSeen: peer.lastSeen,
    userAgent: peer.userAgent || (self && peer.deviceId === sync.localDeviceId.value ? localUserAgent : undefined),
    description: describeUserAgent(peer.userAgent || (self && peer.deviceId === sync.localDeviceId.value ? localUserAgent : undefined)),
  }))
  for (const deviceId of new Set(admittedDevices)) if (!deviceList.some(device => device.deviceId === deviceId)) {
    deviceList.push({ deviceId, name: `Device ${deviceId.slice(0, 6)}`, online: false, reconnecting: false,
      lastSeen: "", userAgent: undefined, description: describeUserAgent(undefined) })
  }
  if (self && sync.localDeviceId.value && !deviceList.some(device => device.deviceId === sync.localDeviceId.value)) deviceList.push({ deviceId: sync.localDeviceId.value, name: "This device", online: true, reconnecting: false, lastSeen: "", userAgent: localUserAgent, description: describeUserAgent(localUserAgent) })
  const peerRole = devices[0]?.role ?? retainedRole
  const name = participantName(personId, self, chat)
  return { personId, name, role: self ? currentRole : personId === ownerId ? "owner" as const : peerRole === "owner" ? "editor" as const : peerRole, online: deviceList.some(device => device.online), reconnecting: awaitingRemote(pendingRemote, deviceList.some(device => device.online)), onlineDevices: deviceList.filter(device => device.online).length, devices: deviceList.length, deviceList, self }
}

function awaitingRemote(pendingRemote: boolean, online: boolean): boolean { return pendingRemote && !online }

function participantName(personId: string, self: boolean, chat: ReturnType<typeof useWorkspaceChat>) {
  return self ? chat.displayName.value || "You" : chat.members.value.find(member => member.personId === personId)?.name ?? `Participant · ${personId.slice(0, 6)}`
}
