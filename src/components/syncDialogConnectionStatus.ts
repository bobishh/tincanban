type SyncDialogConnectionInput = {
  meshPresence?: "connected" | "reconnecting" | "offline" | "empty"
  workspaceConnected?: boolean
  workspaceReconnecting?: boolean
  networkOnline?: boolean
  live?: boolean
}

export function syncDialogConnectionStatus(input: SyncDialogConnectionInput) {
  if (input.networkOnline === false) return { title: "Offline", message: "Waiting for internet. Changes stay saved on this device.", warning: true }
  if (input.workspaceConnected) return { title: "Devices connected", message: "Channel open on this device.", warning: false }
  if (input.meshPresence === "connected") return { title: "Connected via Rusty", message: "", warning: false }
  if (input.workspaceReconnecting) return { title: "Devices reconnecting", message: "Checking the device connection.", warning: false }
  if (input.meshPresence === "reconnecting") return { title: "Checking sync", message: "Waiting for Rusty.", warning: false }
  if (input.meshPresence === "empty") return { title: "Local workspace", message: "Changes are saved on this device.", warning: false }
  return { title: "Sync unavailable", message: "Changes stay saved on this device.", warning: input.live !== false }
}
