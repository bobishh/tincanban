import { meshIngressBudgetProfile } from "../../iroh"
import { meshNetworkConnection, meshNetworkIO, type MeshStream, type MeshConnection, type IrohConnection } from "@meta-uber/mesh-transport"

export type DuplexStream = MeshStream

export type SyncConnection = MeshConnection

export type SyncAcceptor = {
  accept: () => Promise<IrohConnection | undefined>
  close: () => Promise<void>
}

export type SyncNode = {
  endpointId: string
  dial: (remoteEndpoint: string) => Promise<IrohConnection>
  dialWebRtc?: (remoteEndpoint: string) => Promise<IrohConnection>
  dialRelay?: (remoteEndpoint: string) => Promise<IrohConnection>
  accept: () => Promise<SyncAcceptor>
  close: (reason?: string) => Promise<void>
}

export type SyncTransport = {
  start: (secret?: Uint8Array) => Promise<SyncNode>
}

export async function dialWorkspacePeer(node: Pick<SyncNode, "dial" | "dialRelay">, target: string) {
  return meshNetworkConnection(await meshNetworkIO(node.dialRelay ? node.dialRelay(target) : node.dial(target)), meshIngressBudgetProfile())
}

// The SDK shares the read budget across connections to one endpoint. Leave room for incoming frames.
const outbound = new Map<string, Promise<void>>()

export async function withWorkspacePeerConnection<T>(node: Pick<SyncNode, "dial" | "dialRelay">, target: string,
  ensureCurrent: () => void | Promise<void>, operation: (connection: SyncConnection) => Promise<T>) {
  const request = (outbound.get(target) ?? Promise.resolve()).then(async () => {
    await ensureCurrent()
    const connection = await dialWorkspacePeer(node, target)
    try { return await operation(connection) }
    finally { await connection.close().catch(() => {}) }
  })
  const settled = request.then(() => {}, () => {})
  outbound.set(target, settled)
  try { return await request }
  finally { if (outbound.get(target) === settled) outbound.delete(target) }
}
