import { offlineRetryDelay } from "./offlineRetry"
import { parseInvitation, type WorkspaceJoinInvitation } from "@meta-uber/mesh-pairing"
import { userMessage, type DeviceSyncState } from "./deviceSyncState"
import { record } from "../../diagnostics/telemetry"
import type { connectWorkspaceJoin as ConnectWorkspaceJoin } from "./workspaceJoinBrowserFlow"

export function savedWorkspaceInvite(rawInvite: string) {
  try {
    const invite = parseInvitation(rawInvite, Number.NEGATIVE_INFINITY)
    if (invite.kind === "workspace-join") return invite
  } catch { return undefined }
}

export async function showWorkspaceJoinStep(state: DeviceSyncState, invite: WorkspaceJoinInvitation, localIds: string[]) {
  state.invitationWorkspaces.value = invite.workspaces || [{ id: invite.workspaceId, title: invite.workspaceTitle }]
  state.invitationWorkspaceTitle.value = state.invitationWorkspaces.value.map(item => item.title).join(", ")
  if (state.canRenewDevice.value && state.invitationWorkspaces.value.some(item => state.revokedWorkspaceIds.value.includes(item.id))) {
    state.step.value = "workspace-reconnect-confirm"
    return
  }
  if (state.networkOnline.value) {
    // A failed shared import stays failed for this tab. Prepare joining and role checks before accepting.
    const current = state.parsedInvite.value
    state.step.value = "workspace-guest-preparing"
    const loaded = await Promise.all([import("./workspaceJoinBrowserFlow"), import("../workspaceAccessLoader")]).catch(() => undefined)
    if (state.step.value !== "workspace-guest-preparing" || state.parsedInvite.value !== current) return
    if (!loaded) {
      state.error.value = "Couldn’t load the invitation. Check your connection and reopen the link."
      state.step.value = "error"
      return
    }
  }
  state.step.value = state.invitationWorkspaces.value.some(item => localIds.includes(item.id)) ? "workspace-merge-confirm" : "workspace-guest"
}

export async function connectWorkspaceJoin(...args: Parameters<typeof ConnectWorkspaceJoin>) {
  while (args[0].currentRun() === args[1] && !navigator.onLine) {
    args[0].state.step.value = "workspace-reconnecting"
    await args[0].waitToReconnect(offlineRetryDelay(1))
  }
  if (args[0].currentRun() !== args[1]) return
  const module = await import("./workspaceJoinBrowserFlow")
  if (args[0].currentRun() !== args[1]) return
  return module.connectWorkspaceJoin(...args)
}

export function isWorkspacePairingLocation(rawUrl: string, prepare: (url: string) => void) {
  const url = new URL(rawUrl)
  const pairing = url.pathname.replace(/\/$/, "") === "/pair"
  try { record("pairing.route.checked", { phase: pairing ? "pairing" : "ordinary", mode: url.hash ? "fragment_present" : "fragment_absent" }) }
  catch { /* Route diagnostics never change invitation admission. */ }
  if (!pairing || !url.hash) return false
  prepare(rawUrl)
  return true
}


export function reportWorkspaceJoinFailure(state: DeviceSyncState, currentRun: number, run: number, error: unknown) {
  if (run !== currentRun) return
  state.directLive.value = false
  state.step.value = "error"
  console.error("Workspace sync failed", error)
  state.error.value = userMessage(error, "Couldn’t save the received workspaces.")
}
