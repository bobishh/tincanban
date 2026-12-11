import type { HistoryArchiveHost, HistoryArchiveHostSign, HistoryArchiveRequest, HistoryArchiveTransition, HistoryCheckpointRequest, HistoryCheckpointResult,
  HistoryHostReply, HistoryPressureRequest, HistoryPressureResult, HistoryWorkerRequest, HistoryWorkerResponse, HistoryWorkerResult } from "./peerHistoryArchiveWorkerContract"
import type { RustyHistoryBackupCall, RustyHistoryBackupRequest, RustyHistoryBackupSource, RustyHistoryBackupStorage } from "./peerHistoryBackupWorkerOperation"
import type { BlindReplicaConfig } from "../product-replica/config"
import { cloneJsonData } from "../domain/jsonData"

export async function archivePeerHistoryInWorker(request: HistoryArchiveRequest, host: HistoryArchiveHost): Promise<void> {
  const result = await runHistoryWorkerWithHost({ ...request, kind: "archive" }, host)
  if (result !== "archived") throw new Error("History archive worker returned an unexpected result")
}

export async function isPeerHistoryTransitionActive(request: HistoryArchiveTransition): Promise<boolean> {
  const result = await runHistoryWorker({ ...request, kind: "peer-history-transition" })
  if (typeof result === "string" || !("archiveTransitionActive" in result)) throw new Error("History worker returned an unexpected transition result")
  return result.archiveTransitionActive
}

export async function verifyHistoryCheckpoint(request: HistoryCheckpointRequest): Promise<HistoryCheckpointResult> {
  if (typeof window === "undefined") {
    const { checkStoredHistoryCheckpoint } = await import("./historyCheckpointVerification")
    return checkStoredHistoryCheckpoint(request)
  }
  const result = await runHistoryWorker({ ...request, kind: "checkpoint" })
  if (result === "covered" || result === "incomplete" || result === "mismatch") return result
  throw new Error("History checkpoint worker returned an unexpected result")
}

export async function inspectHistoryPressure(request: HistoryPressureRequest): Promise<HistoryPressureResult> {
  if (typeof window === "undefined") {
    const { checkStoredHistoryPressure } = await import("./historyCheckpointVerification")
    return checkStoredHistoryPressure(request)
  }
  const result = await runHistoryWorker({ ...request, kind: "pressure" })
  if (result === "above-limit" || result === "below-limit" || result === "stale") return result
  throw new Error("History pressure worker returned an unexpected result")
}

export async function publishRustyHistoryBackup(source: RustyHistoryBackupSource, storage: RustyHistoryBackupStorage) {
  if (typeof window === "undefined") {
    const { prepareRustyHistoryBackup } = await import("./peerHistoryBackupWorkerOperation")
    return (await prepareRustyHistoryBackup(source, storage)).rustyHistoryBackup
  }
  const result = await runHistoryWorkerWithHost({ ...source, kind: "rusty-history-backup" }, storage)
  if (typeof result !== "string" && "rustyHistoryBackup" in result) return result.rustyHistoryBackup
  throw new Error("Rusty history backup worker returned an unexpected result")
}

type PortableHistorySource = Pick<RustyHistoryBackupStorage, "guard" | "prepare" | "download">

export async function retainHistoryForReplicaDisconnect(config: BlindReplicaConfig, personId: string, guard: () => void,
  portable?: PortableHistorySource) {
  guard()
  const history = await readHistoryForReplicaDisconnect(config, guard)
  guard()
  if (history) {
    const { retainWorkspaceRecoveryArchives } = await import("./workspaceHistoryRecoveryArchives")
    await retainWorkspaceRecoveryArchives(personId, config.workspaceId, history.stageId, [history.source], guard)
  } else if (portable) {
    await retainPortableHistory(config, personId, guard, portable)
  }
  guard()
}

async function retainPortableHistory(config: BlindReplicaConfig, personId: string, guard: () => void, storage: PortableHistorySource) {
  const { defaultStorage } = await import("../storage")
  const { createPeerHistoryBackupRepository } = await import("./peerHistoryBackupRepository")
  const activeBaselineId = await defaultStorage.readWorkspaceBaselineId(config.workspaceId)
  if (!activeBaselineId || !await createPeerHistoryBackupRepository(personId, config, guard).read(activeBaselineId)) return
  const source = { config, personId, activeBaselineId }
  if (typeof window === "undefined") {
    const { retainRustyHistoryBackup } = await import("./peerHistoryBackupWorkerOperation")
    await retainRustyHistoryBackup(source, storage)
  } else if (await runHistoryWorkerWithHost({ ...source, kind: "rusty-history-retain" }, storage) !== "retained") {
    throw new Error("Rusty history retention worker returned an unexpected result")
  }
  if (await defaultStorage.readWorkspaceBaselineId(config.workspaceId) !== activeBaselineId) {
    throw new Error("Workspace history changed during Rusty removal. Retry disconnecting.")
  }
}

async function readHistoryForReplicaDisconnect(config: BlindReplicaConfig, guard: () => void) {
  if (typeof window === "undefined") {
    const { readOfflineRustyHistory } = await import("./historyBaselineStartup")
    return readOfflineRustyHistory(config, guard)
  }
  const result = await runHistoryWorker({ kind: "rusty-history-disconnect", config })
  if (typeof result !== "string" && "offlineRustyHistory" in result) return result.offlineRustyHistory
  throw new Error("Rusty disconnect worker returned an unexpected result")
}

export async function readOwnerHistorySnapshotInWorker(workspaceId: string, guard: () => void) {
  guard()
  if (typeof window === "undefined") {
    const { readOwnerHistorySnapshot } = await import("./receivedHistoryBaselineRepository")
    return readOwnerHistorySnapshot(workspaceId, guard)
  }
  const result = await runHistoryWorker({ kind: "stored-owner-history", workspaceId })
  guard()
  if (typeof result !== "string" && "storedOwnerHistory" in result) return result.storedOwnerHistory
  throw new Error("Stored history worker returned an unexpected result")
}

type HistoryHost = Partial<RustyHistoryBackupStorage & HistoryArchiveHost>
type HistoryHostCall = RustyHistoryBackupCall | HistoryArchiveHostSign

async function runHistoryWorkerWithHost(request: Omit<RustyHistoryBackupRequest, "storage"> |
  (HistoryArchiveRequest & { kind: "archive" }), host: HistoryHost) {
  const channel = new MessageChannel()
  let storageFailure: Error | undefined
  try {
    return await runHistoryWorker({ ...request, storage: channel.port2 }, [channel.port2], renew => {
      channel.port1.onmessage = ({ data, ports: [reply] }: MessageEvent<HistoryHostCall>) => {
        renew()
        if (reply) void answerHistoryHostCall(host, data, reply, error => { storageFailure = error }).catch(() => undefined)
      }
    })
  } catch (error) {
    if (storageFailure && error instanceof Error && storageFailure.message === error.message) throw storageFailure
    throw error
  } finally { channel.port1.close(); channel.port2.close() }
}

async function answerHistoryHostCall(host: HistoryHost, call: HistoryHostCall, reply: MessagePort,
  onFailure: (error: Error) => void) {
  try {
    const operation = Object.hasOwn(host, call.kind) ? host[call.kind] : undefined
    if (!operation) throw new Error("Unsupported history worker host request")
    const result: unknown = await Reflect.apply(operation, host, call.args)
    reply.postMessage({ result } satisfies HistoryHostReply)
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    onFailure(failure)
    reply.postMessage({ error: failure.message } satisfies HistoryHostReply)
  } finally { reply.close() }
}

async function runHistoryWorker(request: HistoryWorkerRequest, transfer: Transferable[] = [],
  onProgress?: (renew: () => void) => void) {
  const worker = new Worker(new URL("./peerHistoryArchiveWorker.ts", import.meta.url),
    { type: "module", name: "peer-history-archive" })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<HistoryWorkerResult>((resolve, reject) => {
      const timeout = request.kind === "archive" || onProgress ? 300_000 : 60_000
      const renew = () => {
        clearTimeout(deadline)
        deadline = setTimeout(() => reject(new Error("History worker timed out")), timeout)
      }
      renew()
      onProgress?.(renew)
      worker.onmessage = ({ data }: MessageEvent<HistoryWorkerResponse>) => {
        if ("error" in data) reject(new Error(data.error))
        else resolve(data.result)
      }
      worker.onerror = event => {
        event.preventDefault()
        reject(new Error(event.message || "History worker could not start"))
      }
      worker.onmessageerror = () => reject(new Error("History worker result could not be decoded"))
      const message = "config" in request ? { ...request, config: cloneJsonData(request.config) } : request
      worker.postMessage(message, transfer)
    })
  } finally {
    clearTimeout(deadline)
    worker.terminate()
  }
}
