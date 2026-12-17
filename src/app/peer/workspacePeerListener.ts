import { BrowserWorkspaceRuntime, readWorkspacePeerOrPairing, type WorkspaceDepartureLookup } from "@meta-uber/mesh-workspace"
import { meshNetworkConnection, meshNetworkIO } from "@meta-uber/mesh-transport"
import { meshIngressBudgetProfile } from "../../iroh"
import { assertPeerAuthorityCurrent } from "./workspacePeerAuthorityFence"
import type { SyncNode } from "./transport"
import type { WorkspaceDocumentV2 } from "../../domain/model"
import type { SyncConnection, DuplexStream } from "./transport"

/** Route incoming SDK requests only to an admitted local checkpoint. */
export async function startWorkspacePeerListener(node: SyncNode,
  runtimes: ReadonlyMap<string, BrowserWorkspaceRuntime<WorkspaceDocumentV2>>, onError: (error: unknown) => void,
  pairing?: (frame: Uint8Array, stream: DuplexStream, connection: SyncConnection) => Promise<void>,
  findDeparture?: WorkspaceDepartureLookup) {
  const acceptor = await node.accept()
  let closed = false
  const connections = new Set<{ close(): Promise<void> }>()
  const done = (async () => {
    while (!closed) {
      let incoming
      try { incoming = await acceptor.accept() } catch (error) { if (!closed) onError(error); break }
      if (!incoming) break
      void (async () => {
        const connection = meshNetworkConnection(await meshNetworkIO(Promise.resolve(incoming)), meshIngressBudgetProfile())
        connections.add(connection)
        try {
          while (!closed) {
            const request = await readWorkspacePeerOrPairing(connection)
            if (!request.workspacePeer) {
              if (!pairing) throw new Error("Workspace pairing is unavailable")
              await pairing(request.frame, request.stream, connection)
              break
            }
            await BrowserWorkspaceRuntime.receiveRoutedPeer(connection, async workspace => {
              const runtime = runtimes.get(workspace)
              if (!runtime) return undefined
              await assertPeerAuthorityCurrent(workspace)
              return runtime
            }, request, findDeparture)
          }
        } catch (error) { if (!closed) onError(error) }
        finally { connections.delete(connection); await connection.close().catch(() => {}) }
      })().catch(error => { if (!closed) onError(error) })
    }
  })()
  return { done, async close() {
    closed = true
    await acceptor.close().catch(() => {})
    await Promise.all([...connections].map(connection => connection.close().catch(() => {})))
    await done
  } }
}
