import type { WorkspacePayloadPeer } from "@meta-uber/mesh-workspace"
import type { WorkspaceSyncStore } from "./workspaceSyncStore"

export type WorkspaceChatStore = Pick<WorkspaceSyncStore, "readPeerChat" | "mergeChat">

export function workspaceChatPayloads(workspace: string, store: WorkspaceChatStore, history: boolean) {
  return {
    read: async (known = new Set<string>()) =>
      (await store.readPeerChat?.(workspace, known) ?? []).map(value => ({ kind: "chat", value })),
    async receive(peer: WorkspacePayloadPeer, payload: unknown, ensureCurrent: () => Promise<void>) {
      const message = payload as { kind?: string; value?: unknown } | null
      if (message?.kind !== "chat") throw new Error("Invalid workspace chat payload")
      return store.mergeChat?.(workspace, message.value, history, peer.device, ensureCurrent)
    },
  }
}
