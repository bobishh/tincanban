type SyncDialogConnectionInput = {
  meshPresence?: "connected" | "reconnecting" | "offline" | "empty"
  workspaceConnected?: boolean
  workspaceReconnecting?: boolean
  networkOnline?: boolean
  retryAt?: number
  now: number
  live?: boolean
}

export function syncDialogConnectionStatus(input: SyncDialogConnectionInput) {
  if (input.networkOnline === false) return { title: "Offline", message: "Waiting for internet. Changes stay saved on this device.", warning: true }
  if (input.workspaceConnected) return { title: "Devices connected", message: "Channel open on this device.", warning: false }
  if (input.meshPresence === "connected") return { title: "Connected via Rusty", message: "", warning: false }
  if (input.workspaceReconnecting) return { title: "Devices reconnecting", message: "Checking the device connection.", warning: false }
  if (input.meshPresence === "reconnecting") return { title: "Checking sync", message: "Waiting for Rusty.", warning: false }
  if (input.meshPresence === "empty") return { title: "Local workspace", message: "Changes are saved on this device.", warning: false }
  const message = input.retryAt
    ? `Retrying in ${Math.max(1, Math.ceil((input.retryAt - input.now) / 1_000))}s.`
    : "Changes stay saved on this device."
  return { title: "Sync unavailable", message, warning: input.live !== false }
}
