import type { BlobDescriptor } from "@meta-uber/mesh-blob"
import type { AttachmentSource } from "../rusty/attachmentReplicationTypes"
import type { WorkspaceKeeperPort } from "./workspaceKeeperPort"
import type { DeviceSyncState } from "./deviceSyncState"
import type { LocalProfile } from "../../domain/identity"
import { meshTrace } from "../../diagnostics/meshTrace"

export type LiveWorkspaceSync = {
  heartbeat?: () => Promise<void>
  deliverBoard?: (workspaceId: string) => Promise<void>
  deliverAll?: () => Promise<void>
  deliverChat?: (workspaceId: string) => Promise<void>
  readArchiveObject?: (workspaceId: string, baselineId: string, objectId: string, guard: () => Promise<void>) => Promise<Uint8Array | undefined>
  readBlob?: (workspaceId: string, descriptor: BlobDescriptor) => Promise<AttachmentSource>
  revokePerson?: (workspaceId: string, personId: string) => Promise<void>
  revokeDevice?: (workspaceId: string, personId: string, deviceId: string) => Promise<void>
  admittedDevices?: (workspaceId: string, personId: string) => Promise<{ person: string; device: string }[]>
  leaveWorkspace?: (workspaceId: string, keepCopy?: boolean) => Promise<void>
  transferOwnership?: (workspaceId: string, personId: string) => Promise<void>
  renewPersonAccess?: (workspaceId: string, personId: string) => Promise<{ pending: boolean }>
  promotePerson?: (workspaceId: string, personId: string) => Promise<{ pending: boolean }>
  setSuccessor?: (workspaceId: string, personId: string | null) => Promise<void>
  voteForSuccessor?: (workspaceId: string, personId: string) => Promise<void>
  claimSuccession?: (workspaceId: string) => Promise<void>
  keeper?: WorkspaceKeeperPort
  close: () => Promise<void>
  done: Promise<void>
}

type LiveContext = {
  state: DeviceSyncState
  session(): LiveWorkspaceSync | undefined
  activeWorkspaceId?: () => string
  availableWorkspaces: { value: { id: string; title: string }[] }
  currentRun(): number
  getProfile(): Promise<LocalProfile>
}

export function workspaceSessionActions(context: LiveContext) {
  async function revokePeer(personId: string) {
    const session = context.session()
    const workspaceId = context.activeWorkspaceId?.()
    if (!workspaceId || !session?.revokePerson) throw new Error("Workspace peer session is unavailable")
    await session.revokePerson(workspaceId, personId)
  }

  async function withActiveWorkspace<T>(operation: (workspaceId: string, session: LiveWorkspaceSync) => Promise<T>): Promise<T> {
    const workspaceId = context.activeWorkspaceId?.(), session = context.session()
    if (!workspaceId || !session || !context.state.liveWorkspaceIds.value.includes(workspaceId)) {
      throw new Error("Workspace peer session is unavailable")
    }
    const { assertPeerAuthorityCurrent } = await import("./workspacePeerAuthorityFence")
    await assertPeerAuthorityCurrent(workspaceId)
    if (context.session() !== session || context.activeWorkspaceId?.() !== workspaceId) throw new Error("Workspace peer session changed")
    return operation(workspaceId, session)
  }

  return {
    ...workspaceDeviceActions(context),
    deliverBoard: async (intent: { workspaceId: string }) => {
      const session = context.session()
      meshTrace("peer.session.deliver", { workspaceId: intent.workspaceId, registered: Boolean(session?.deliverBoard),
        workspaces: context.state.liveWorkspaceIds.value, run: context.currentRun() })
      if (!session?.deliverBoard) throw new Error(`No active workspace peer session for ${intent.workspaceId}`)
      await session.deliverBoard(intent.workspaceId)
    },
    deliverUnknownBoard: async () => {
      const session = context.session()
      if (!session?.deliverAll) throw new Error("No active workspace peer session")
      await session.deliverAll()
    },
    deliverChat: async (workspaceId: string) => {
      const session = context.session()
      if (!session?.deliverChat) throw new Error("No active workspace peer session")
      await session.deliverChat(workspaceId)
    },
    readArchiveObject: async (workspaceId: string, baselineId: string, objectId: string, guard: () => Promise<void>) =>
      context.session()?.readArchiveObject?.(workspaceId, baselineId, objectId, guard),
    readBlob: async (workspaceId: string, descriptor: BlobDescriptor) => {
      const session = context.session()
      if (!session?.readBlob) throw new Error("No active workspace peer session")
      return session.readBlob(workspaceId, descriptor)
    },
    renewPeerAccess: (personId: string) => withActiveWorkspace((id, session) => {
      if (!session.renewPersonAccess) throw new Error("Workspace access renewal is unavailable")
      return session.renewPersonAccess(id, personId)
    }),
    promotePeer: (personId: string) => withActiveWorkspace((id, session) => {
      if (!session.promotePerson) throw new Error("Workspace promotion is unavailable")
      return session.promotePerson(id, personId)
    }),
    revokePeer,
    transferOwnership: async (personId: string) => {
      const session = context.session()
      const workspaceId = context.activeWorkspaceId?.()
      if (!workspaceId || !session?.transferOwnership) throw new Error("Workspace peer session is unavailable")
      await session.transferOwnership(workspaceId, personId)
    },
    setSuccessor: (personId: string | null) => withActiveWorkspace((id, session) => {
      if (!session.setSuccessor) throw new Error("Workspace succession policy is unavailable")
      return session.setSuccessor(id, personId)
    }),
    voteForSuccessor: (personId: string) => withActiveWorkspace((id, session) => {
      if (!session.voteForSuccessor) throw new Error("Workspace succession voting is unavailable")
      return session.voteForSuccessor(id, personId)
    }),
    claimSuccession: () => withActiveWorkspace((id, session) => {
      if (!session.claimSuccession) throw new Error("Workspace succession claim is unavailable")
      return session.claimSuccession(id)
    }),
  }
}

function workspaceDeviceActions(context: LiveContext) {
  async function removableDeviceWorkspaces(personId: string, deviceId: string, selection?: string[]) {
    const session = context.session()
    const profile = await context.getProfile()
    const { peerStore } = await import("./peerStore")
    const result: { id: string; title: string }[] = []
    for (const workspace of context.availableWorkspaces.value) {
      if (selection && !selection.includes(workspace.id)) continue
      const authority = await peerStore.getWorkspaceAuthority(workspace.id)
      if (!authority || authority.ownerPersonId !== profile.identity.personId || authority.ownerPublicKey !== profile.identity.publicKey) continue
      const members = session?.admittedDevices && context.state.liveWorkspaceIds.value.includes(workspace.id)
        ? await session.admittedDevices(workspace.id, personId)
        : await offlineOwnerDevices(workspace.id, personId)
      if (context.session() !== session) throw new Error("Workspace peer session was replaced")
      if (members.filter(member => member.device === deviceId && member.person === personId).length === 1 &&
          members.filter(member => member.device === deviceId).length === 1) result.push(workspace)
    }
    return result
  }

  async function removeDevice(personId: string, deviceId: string, workspaceIds: string[]) {
    const session = context.session()
    const allowed = new Set((await removableDeviceWorkspaces(personId, deviceId, workspaceIds)).map(workspace => workspace.id))
    if (!workspaceIds.length || new Set(workspaceIds).size !== workspaceIds.length || workspaceIds.some(id => !allowed.has(id))) {
      throw new Error("Workspace device binding is unavailable or ambiguous")
    }
    for (const workspaceId of workspaceIds) {
      if (context.session() !== session) throw new Error("Workspace peer session was replaced")
      if (session?.revokeDevice && context.state.liveWorkspaceIds.value.includes(workspaceId)) await session.revokeDevice(workspaceId, personId, deviceId)
      else await offlineOwnerRevoke(workspaceId, personId, deviceId)
    }
    context.state.ownershipRevision.value += 1
  }

  async function offlineOwner(workspaceId: string) {
    const run = context.currentRun(), profile = await context.getProfile()
    const assertActive = () => { if (context.currentRun() !== run) throw new Error("Workspace identity session changed") }
    return { workspaceId, profile, assertActive }
  }

  async function offlineOwnerDevices(workspaceId: string, personId: string) {
    const { profile, assertActive } = await offlineOwner(workspaceId)
    return (await import("./workspaceOwnerRevocation")).admittedWorkspaceDevices(workspaceId, personId, profile, assertActive)
  }

  async function offlineOwnerRevoke(workspaceId: string, personId: string, deviceId: string) {
    await (await import("./workspaceOwnerRevocation")).revokeWorkspaceDevice({ ...await offlineOwner(workspaceId), personId, deviceId })
  }

  return {
    admittedDevices: async (workspaceId: string, personId: string) => {
      if (context.activeWorkspaceId?.() !== workspaceId) throw new Error("Workspace peer session changed")
      const session = context.session()
      const devices = session?.admittedDevices && context.state.liveWorkspaceIds.value.includes(workspaceId)
        ? await session.admittedDevices(workspaceId, personId)
        : await offlineOwnerDevices(workspaceId, personId)
      if (context.session() !== session || context.activeWorkspaceId?.() !== workspaceId) throw new Error("Workspace peer session changed")
      return devices
    },
    removableDeviceWorkspaces,
    removeDevice,
  }
}
