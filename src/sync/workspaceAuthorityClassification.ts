import { authorityValidationFingerprint } from "./changeAuthorization"
import type { PeerStore } from "./peerStore"
import type { WorkspaceSetStore } from "./workspaceSet"
import { WorkspaceBoundaryPendingError } from "../workspaceAvailability"

/** Shares history validation across handshakes until durable rights change. */
export class WorkspaceAuthorityClassification {
  async classifyStored(workspaceId: string, store: Pick<PeerStore, "getWorkspaceAuthority" | "getWorkspaceCredential">,
    workspaceStore: Pick<WorkspaceSetStore, "reclassify">, source: "local" | "peer",
    report: (event: "reused" | "waiting-for-history") => void): Promise<void> {
    if (!workspaceStore.reclassify) return
    try {
      if (!store.getWorkspaceAuthority) {
        await workspaceStore.reclassify(workspaceId)
        return
      }
      const authority = await store.getWorkspaceAuthority(workspaceId) ?? await store.getWorkspaceCredential(workspaceId)
      await this.reclassify(workspaceId, authorityValidationFingerprint(authority),
        () => workspaceStore.reclassify!(workspaceId), () => report("reused"))
    } catch (error) {
      if (!(error instanceof WorkspaceBoundaryPendingError) || source !== "peer") throw error
      // Keep authenticated peers reachable so they can deliver the missing history.
      report("waiting-for-history")
    }
  }

  private readonly entries = new Map<string, { fingerprint: string; done: Promise<void> }>()

  reclassify(workspaceId: string, fingerprint: string, operation: () => Promise<void>, reused: () => void): Promise<void> {
    const previous = this.entries.get(workspaceId)
    if (previous?.fingerprint === fingerprint) { reused(); return previous.done }
    const entry = { fingerprint, done: Promise.resolve() }
    // Install before invoking the operation so overlapping handshakes share it.
    entry.done = Promise.resolve().then(operation).catch(error => {
      if (this.entries.get(workspaceId) === entry) this.entries.delete(workspaceId)
      throw error
    })
    this.entries.set(workspaceId, entry)
    return entry.done
  }
}
