import type { GossipStateMachine } from "@meta-uber/mesh-replication"
import { MeshNetworkError, type MeshStream, type MeshConnection, type IrohConnection } from "@meta-uber/mesh-transport"

export type DuplexStream = MeshStream

export type SyncConnection = MeshConnection

/** Bound handshake I/O independently of the verification and journal work that follows. */
export async function openWorkspaceHandshakeStream(connection: SyncConnection): Promise<DuplexStream> {
  const stream = await handshakeIo("stream", () => connection.openStream())
  return {
    ...stream,
    send: bytes => handshakeIo("request", () => stream.send(bytes)),
    closeSend: () => handshakeIo("request finish", () => stream.closeSend()),
    read: limit => handshakeIo("response", () => stream.read(limit)),
  }
}

async function handshakeIo<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MeshNetworkError(`Workspace handshake ${stage} timed out`)), 5_000)
  })
  try { return await Promise.race([operation(), deadline]) }
  finally { clearTimeout(timer) }
}

export type SyncAcceptor = {
  accept: () => Promise<IrohConnection | undefined>
  close: () => Promise<void>
}

export type SyncNode = {
  endpointId: string
  createGossipEngine: () => GossipStateMachine
  dial: (remoteEndpoint: string) => Promise<IrohConnection>
  dialWebRtc?: (remoteEndpoint: string) => Promise<IrohConnection>
  dialRelay?: (remoteEndpoint: string) => Promise<IrohConnection>
  accept: () => Promise<SyncAcceptor>
  close: (reason?: string) => Promise<void>
}

export type SyncTransport = {
  start: (secret?: Uint8Array) => Promise<SyncNode>
}
