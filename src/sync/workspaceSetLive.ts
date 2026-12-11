import { BrowserMeshScopeSync, createLiveWorkspaceSession, type RustLiveWorkspaceSession } from "@meta-uber/mesh-runtime"
import { inspectPairingFrame } from "@meta-uber/mesh-pairing"
import { createBackgroundMeshScope } from "./meshScopeClient"
import { createScopeShutdown, guardScopeStream } from "./scopeShutdown"
import { HandoffConfirmationInbox } from "./handoffConfirmation"
import { WorkspaceChangeRejected } from "./changeAuthorization"
import { MeshNetworkError as SyncNetworkError } from "@meta-uber/mesh-transport"
import { meshIngressTransferDeadlineMs } from "../iroh"
import { meshTrace } from "./meshTrace"
import { createProofTransferRestarter } from "./proofTransferRestart"
import { serveOwnerOfferProofs } from "./ownerOfferProofs"
import type { DuplexStream, SyncConnection } from "./transport"
import { createPeerHistoryObjectReader } from "./workspaceSetHistory"
import { isPeerHistoryFrame, readPeerHistoryRequestOrPairing } from "./peerHistoryTransport"
import type { LiveWorkspaceSync, WorkspaceSetStore, WorkspaceSetWorkspace, WorkspaceSetFactory, LiveWorkspaceOptions } from "./workspaceSet"

const MESH_HEARTBEAT_TIMEOUT_MS = 12_000

async function measureScopePhase<T>(phase: string, workspaceId: string, peerId: string,
  operation: () => Promise<T>, byteLength?: number): Promise<T> {
  const started = performance.now()
  try { return await operation() }
  finally {
    const elapsedMs = Math.round(performance.now() - started)
    if (elapsedMs >= 250) meshTrace("workspace.scope.phase", {
      phase, workspaceId: workspaceId, peerId: peerId, elapsedMs,
      ...(byteLength === undefined ? {} : { byteLength }),
    }, "warn")
  }
}

// The receipt binds the payload to this authenticated stream. A timeout leaves the outcome unknown.
export async function publishConfirmedWorkspace(connection: SyncConnection, secret: string, bytes: Uint8Array, timeoutMs = MESH_HEARTBEAT_TIMEOUT_MS): Promise<void> {
  const protocol = createLiveWorkspaceSession("confirmed-delivery", secret)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      (async () => {
        const stream = await connection.openStream()
        await stream.send(protocol.encode("mesh-durable-batch", bytes))
        await stream.closeSend()
        protocol.verifySavedReceipt(await stream.read(), bytes)
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Ownership delivery is unconfirmed. Reconnect and retry the same transfer.")), timeoutMs)
      }),
    ])
  } finally { clearTimeout(timer); protocol.free?.() }
}

export async function publishGossipPacket(connection: SyncConnection, secret: string, packet: Uint8Array): Promise<void> {
  const protocol = createLiveWorkspaceSession("gossip", secret)
  try {
    const frame = protocol.encode("mesh-iroh-gossip", packet)
    const stream = await connection.openStream()
    await stream.send(frame)
    await stream.closeSend()
  } finally { protocol.free?.() }
}

async function confirmHeartbeat(connection: SyncConnection, secret: string): Promise<void> {
  const protocol = createLiveWorkspaceSession("heartbeat", secret)
  const stream = await connection.openStream()
  await stream.send(protocol.encode("sync-heartbeat", new Uint8Array()))
  await stream.closeSend()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const frame = await Promise.race([
      stream.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SyncNetworkError("Mesh heartbeat timed out")), MESH_HEARTBEAT_TIMEOUT_MS)
      }),
    ])
    protocol.verifyHeartbeatAck(frame)
  } finally {
    clearTimeout(timer)
    protocol.free?.()
  }
}

function enqueueHeartbeat(
  queue: Promise<void>,
  isStopped: () => boolean,
  connection: SyncConnection,
  secret: string,
): Promise<void> {
  return queue.then(async () => {
    if (!isStopped()) await confirmHeartbeat(connection, secret)
  })
}

export function createLiveWorkspaceJoinControl(
  connection: SyncConnection,
  secret: string,
  options: LiveWorkspaceOptions,
): LiveWorkspaceSync {
  const protocol = createLiveWorkspaceSession("workspace-set", secret)
  let stopped = false
  let heartbeatQueue = Promise.resolve()
  const handoffConfirmations = new HandoffConfirmationInbox()
  const handlers = new Set<Promise<void>>()
  const peerHistoryGuard = async () => {
    if (stopped) throw new SyncNetworkError("Direct peer session is no longer current")
    await options.ensureCurrent?.()
    if (stopped) throw new SyncNetworkError("Direct peer session is no longer current")
  }
  const peerHistory = createPeerHistoryObjectReader(connection, peerHistoryGuard)
  let receiveFailure: unknown
  let pendingTransferTimer: ReturnType<typeof setTimeout> | undefined
  const done = (async () => {
    while (!stopped) {
      const stream = await connection.acceptStream()
      if (stopped) return
      const task = (async () => {
        const frame = await readPeerHistoryRequestOrPairing(stream)
        let frameType: string | undefined
        try {
          frameType = inspectPairingFrame(frame).type
          if (frameType === "mesh-handoff-confirmed") {
            handoffConfirmations.push(stream, frame)
            return
          }
        } catch { /* Not a pairing frame; decode below. */ }
        const operation = protocol.receiveWithPlan(frame)
        if (!operation) {
          if (frameType === "mesh-owner-workspace-offer-page-v1" || frameType === "mesh-control-sync") {
            pendingTransferTimer ??= setTimeout(() => {
              pendingTransferTimer = undefined
              protocol.clearPendingTransfers()
            }, meshIngressTransferDeadlineMs())
          }
          await stream.closeSend()
          return
        }
        if (pendingTransferTimer) clearTimeout(pendingTransferTimer)
        pendingTransferTimer = undefined
        await applyWorkspaceJoinControlPlan(protocol, operation, stream, frame, options, handoffConfirmations)
      })().catch(async error => {
        if (!stopped) { receiveFailure = error; await connection.close().catch(() => {}) }
      })
      handlers.add(task)
      void task.then(() => handlers.delete(task))
    }
  })().catch(error => { if (!stopped) throw receiveFailure ?? error })
  return {
    done,
    readHistoryObject: (baselineId, objectId, binding) => peerHistory.read(objectId, binding, baselineId),
    readHistoryBaseline: (workspaceId, baselineId) => peerHistory.readBaseline(workspaceId, baselineId),
    readHistoryDocument: (descriptor, workspaceId) => peerHistory.readDocument(descriptor, workspaceId),
    publish: async () => {},
    heartbeat() {
      heartbeatQueue = enqueueHeartbeat(heartbeatQueue, () => stopped, connection, secret)
      return heartbeatQueue
    },
    async close() {
      stopped = true
      if (pendingTransferTimer) clearTimeout(pendingTransferTimer)
      pendingTransferTimer = undefined
      protocol.clearPendingTransfers()
      await connection.close()
      await Promise.allSettled(handlers)
      protocol.free?.()
    },
  }
}

function requiredHandler<T>(handler: T | undefined, message: string): T {
  if (!handler) throw new Error(message)
  return handler
}

async function applyWorkspaceJoinControlPlan(
  protocol: RustLiveWorkspaceSession,
  operation: NonNullable<ReturnType<RustLiveWorkspaceSession["receiveWithPlan"]>>,
  stream: DuplexStream,
  frame: Uint8Array,
  options: LiveWorkspaceOptions,
  handoffConfirmations?: HandoffConfirmationInbox,
): Promise<void> {
  const bytes = Uint8Array.from(operation.action.payload ?? [])
  const effects: Record<string, () => Promise<void>> = {
    sendSavedAcknowledgement: async () => { await stream.send(protocol.acknowledgeSaved(bytes)) },
    sendHeartbeatAcknowledgement: async () => { await stream.send(protocol.encode("sync-heartbeat-ack", new Uint8Array())) },
    handleOwnerWorkspaceOffer: async () => {
      await requiredHandler(options.ownerWorkspaceOfferFrame === "mesh-owner-workspace-offer" || options.ownerWorkspaceOfferFrame === "mesh-owner-workspace-offer-page-v1"
        ? options.onOwnerWorkspaceOffer : undefined, "Unsupported owner workspace offer")(bytes)
    },
    handleGossip: async () => {
      await requiredHandler(options.onGossipPacket, "Unsupported gossip packet")(bytes)
    },
    handleHandoffRequest: async () => {
      await requiredHandler(options.onHandoffRequest, "Unsupported handoff request")(stream, frame,
        handoffConfirmations?.acceptStream ?? (async () => { throw new Error("No handoff confirmation reader") }))
    },
    closeSend: async () => { await stream.closeSend() },
    unsupportedControl: async () => { throw new Error("Unsupported live workspace action: control") },
    unsupportedSnapshot: async () => { throw new Error("Unsupported live workspace action: snapshot") },
  }
  for (const effect of operation.plan.effects) {
    const runEffect = effects[effect]
    if (!runEffect) throw new Error(`Unsupported live workspace effect: ${effect}`)
    await runEffect()
  }
}

type WorkspaceControlContext = {
  connection: SyncConnection
  secret: string
  store: WorkspaceSetStore
  workspaceId: string
  remoteDeviceId: string
  historyReplica: ReturnType<WorkspaceSetFactory>
  peerHistoryGuard: () => Promise<void>
  options: LiveWorkspaceOptions
}

function createWorkspaceControlScope(context: WorkspaceControlContext) {
  const { connection, secret, store, workspaceId, remoteDeviceId, historyReplica, peerHistoryGuard, options } = context
  const unsupportedDocument = async () => { throw new Error("Workspace documents use the shared journal") }
  return new BrowserMeshScopeSync(createBackgroundMeshScope(workspaceId, secret), {
    documentSyncAllowed: () => false,
    readDocument: unsupportedDocument,
    persistDocument: unsupportedDocument,
    readChat: store.readChat ? known => store.readChat!(workspaceId, known, remoteDeviceId) : undefined,
    readMesh: store.readMesh ? () => store.readMesh!(workspaceId) : undefined,
    mergeDurableBatch: bytes => historyReplica.receiveControlBatch(bytes, remoteDeviceId,
      peerHistoryGuard, options),
    mergeChat: store.mergeChat ? chat => store.mergeChat!(workspaceId, chat, false, remoteDeviceId) : undefined,
    mergeMesh: store.mergeMesh ? mesh => store.mergeMesh!(workspaceId, mesh) : undefined,
    onTiming: timing => {
      const elapsedMs = Math.round(timing.elapsedMs)
      if (elapsedMs >= 250) meshTrace("workspace.scope.queue", {
        operation: timing.operation, operationId: timing.operationId, phase: timing.phase,
        workspaceId, peerId: remoteDeviceId, elapsedMs,
        ...(timing.frameBytes === undefined ? {} : { frameBytes: timing.frameBytes }),
      }, "warn")
    },
    onOwnerWorkspaceOffer: options.ownerWorkspaceOfferFrame && options.onOwnerWorkspaceOffer
      ? bytes => options.onOwnerWorkspaceOffer!(bytes) : undefined,
    onGossip: options.onGossipPacket,
    onHandoffRequest: options.onHandoffRequest
      ? (stream, frame) => options.onHandoffRequest!(stream, frame, connection.acceptStream) : undefined,
  })
}

export function createLiveWorkspaceControl(
  connection: SyncConnection,
  secret: string,
  store: WorkspaceSetStore,
  workspaceId: string,
  remoteDeviceId: string,
  createReplica: (store: WorkspaceSetStore, entries: WorkspaceSetWorkspace[]) => ReturnType<WorkspaceSetFactory>,
  onDocumentRejected?: (error: WorkspaceChangeRejected | null) => void,
  options: LiveWorkspaceOptions = {},
): LiveWorkspaceSync {
  let stopped = false
  const restartProofTransfer = createProofTransferRestarter(connection, { workspaceId, peerId: remoteDeviceId })
  const rejectionState = { last: undefined as string | undefined }
  let heartbeatQueue = Promise.resolve()
  const liveness = createLiveWorkspaceSession(workspaceId, secret)
  const frameHandlers = new Set<Promise<void>>()
  const peerHistoryGuard = async () => {
    if (stopped) throw new SyncNetworkError("Direct peer session is no longer current")
    await options.ensureCurrent?.()
    if (stopped) throw new SyncNetworkError("Direct peer session is no longer current")
  }
  const peerHistory = createPeerHistoryObjectReader(connection, peerHistoryGuard)
  const historyReplica = createReplica(store, [workspaceId])
  const scope = createWorkspaceControlScope({ connection, secret, store, workspaceId, remoteDeviceId,
    historyReplica, peerHistoryGuard, options })
  const sendFrame = async (frame: Uint8Array, kind: "document" | "control"): Promise<boolean> => {
    if (stopped) return false
    const stream = guardScopeStream(await measureScopePhase(`transport.${kind}.open`, workspaceId, remoteDeviceId,
      () => connection.openStream(), frame.byteLength), peerHistoryGuard)
    await measureScopePhase(`transport.${kind}.send`, workspaceId, remoteDeviceId, () => stream.send(frame), frame.byteLength)
    await measureScopePhase(`transport.${kind}.close-send`, workspaceId, remoteDeviceId, () => stream.closeSend(), frame.byteLength)
    return true
  }
  const receive = async (stream: DuplexStream, frame: Uint8Array): Promise<void> => {
    try {
      if (await historyReplica.servePeerHistoryBaselineRead(frame, stream, remoteDeviceId, peerHistoryGuard)) return
      if (await historyReplica.servePeerHistoryDocumentRead(frame, stream, remoteDeviceId, peerHistoryGuard)) return
      if (await historyReplica.servePeerHistoryObjectRead(frame, stream, remoteDeviceId, peerHistoryGuard)) return
      if (await serveOwnerOfferProofs(connection, secret, stream, frame)) return
      const reply = guardScopeStream(stream, peerHistoryGuard)
      await measureScopePhase("scope.receive", workspaceId, remoteDeviceId,
        () => scope.receive(reply, frame), frame.byteLength)
    }
    catch (error) {
      await restartProofTransfer(error)
      if (!(error instanceof WorkspaceChangeRejected)) throw error
      if (rejectionState.last !== error.message) onDocumentRejected?.(error)
      rejectionState.last = error.message
    }
  }
  const incomingContext = { isStopped: () => stopped, liveness, receive, workspaceId, remoteDeviceId }
  const shutdown = createScopeShutdown(scope, connection, () => { stopped = true }, () => { liveness.free?.() },
    error => meshTrace("workspace.scope.close.failed", {
      workspaceId, peerId: remoteDeviceId, reason: error instanceof Error ? error.message : String(error),
    }, "warn", error))
  const done = (async () => {
    try {
      while (!stopped) {
        const stream = await connection.acceptStream()
        if (stopped) return
        // Keep accepting independent QUIC streams while application storage
        // waits. Scope runtime still serializes document/control mutations.
        const task = handleLiveWorkspaceStream(stream, incomingContext)
        frameHandlers.add(task)
        void task.finally(() => frameHandlers.delete(task))
        if (frameHandlers.size >= 32) await Promise.race(frameHandlers)
      }
    } catch (error) { if (!stopped) throw error }
  })().finally(() => shutdown.drain())
  return {
    done,
    readHistoryObject: (baselineId, objectId, binding) => peerHistory.read(objectId, binding, baselineId),
    readHistoryBaseline: (workspaceId, baselineId) => peerHistory.readBaseline(workspaceId, baselineId),
    readHistoryDocument: (descriptor, workspaceId) => peerHistory.readDocument(descriptor, workspaceId),
    async reconcile() {
      if (stopped) return
      // The workspace journal reconciles documents separately from this control session.
      try { await measureScopePhase("scope.reconcile-total", workspaceId, remoteDeviceId,
        () => scope.publish(sendFrame)) }
      catch (error) { if (!stopped) throw error }
    },
    async publish() {
      if (stopped) return
      try { await measureScopePhase("scope.publish-total", workspaceId, remoteDeviceId,
        () => scope.publish(sendFrame)) }
      catch (error) { if (!stopped) throw error }
    },
    heartbeat() {
      heartbeatQueue = enqueueHeartbeat(heartbeatQueue, () => stopped, connection, secret)
      return heartbeatQueue
    },
    close: shutdown.close,
  }
}

async function handleLiveWorkspaceStream(stream: DuplexStream, context: {
  isStopped: () => boolean
  liveness: RustLiveWorkspaceSession
  receive: (stream: DuplexStream, frame: Uint8Array) => Promise<void>
  workspaceId: string
  remoteDeviceId: string
}): Promise<void> {
  const { liveness, receive, workspaceId, remoteDeviceId } = context
    const started = performance.now()
    let kind = "unread"
    try {
      const frame = await readPeerHistoryRequestOrPairing(stream)
      if (context.isStopped()) return
      kind = isPeerHistoryFrame(frame) ? "workspace-history" : inspectPairingFrame(frame).type
      meshTrace("workspace.receive.started", {
        workspaceId: workspaceId, peerId: remoteDeviceId, kind,
      })
      if (kind === "sync-heartbeat") {
        // Rust authenticates and validates heartbeat independently of pending
        // document storage. A liveness ACK never acknowledges persisted data.
        const operation = liveness.receiveWithPlan(frame)
        if (!operation || operation.action.kind !== "heartbeat") throw new Error("Invalid mesh heartbeat")
        await applyWorkspaceJoinControlPlan(liveness, operation, stream, frame, {})
      } else await receive(stream, frame)
    } catch (error) {
      if (!context.isStopped()) meshTrace("workspace.frame.rejected", {
        workspaceId: workspaceId, peerId: remoteDeviceId,
        reason: error instanceof Error ? error.message : String(error),
      }, "warn", error)
      await stream.closeSend().catch(() => {})
    } finally {
      meshTrace("workspace.receive.completed", {
        workspaceId: workspaceId, peerId: remoteDeviceId, kind,
        elapsedMs: Math.round(performance.now() - started),
      })
    }
}
