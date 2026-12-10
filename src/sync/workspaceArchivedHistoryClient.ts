import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import type { ArchiveEncryptionScope, EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"
import type { verifyReceivedWireHistoryBaseline, WireHistoryBaseline } from "../product-replica"
import type { StoredReceivedHistoryBaseline } from "../storageJournal"
import type { createHistoryArchiveReader } from "./historyArchiveReader"
import type { HistoryHostReply } from "./peerHistoryArchiveWorkerContract"

export type ArchivedHistorySource = { scope?: ArchiveEncryptionScope } & (
  { kind: "rusty"; wire: WireHistoryBaseline; scope: ArchiveEncryptionScope;
    pinnedStorage: Parameters<typeof verifyReceivedWireHistoryBaseline>[0]["pinnedStorage"] } |
  { kind: "stored-peer"; row: StoredReceivedHistoryBaseline } |
  { kind: "retained-peer"; signedJson: Uint8Array; document: Uint8Array }
)

type Reader = ReturnType<typeof createHistoryArchiveReader>
type ListPage = Awaited<ReturnType<Reader["listEntity"]>>
export type ArchivedVersion = Awaited<ReturnType<Reader["readItemVersion"]>>

export type ArchivedHistoryRequest =
  { kind: "archived-history-list"; sourceId: string; entityId: string; after?: string } |
  { kind: "archived-history-version"; sourceId: string; entityId: string; hash: string } |
  { kind: "archived-history-parent"; sourceId: string; parentId: string; baselineId: string; childEpoch: number }
export type ArchivedHistoryJob = ArchivedHistoryRequest & { host: MessagePort; trustedScopeAuthority: unknown }
export type ArchivedHistoryPage = { page: ListPage; previousBaselineId?: string }
type JobResult = ArchivedHistoryPage | ArchivedVersion | true
export type ArchivedHistoryResponse = { result: JobResult } | { error: string }

export type ArchivedHistoryHostCall =
  { kind: "guard" } |
  { kind: "source"; sourceId: string } |
  { kind: "download"; sourceId: string; objectId: string } |
  { kind: "read"; sourceId: string; objectId: string; binding: ArchiveObjectReadBinding }
type ArchivedHistoryHost = {
  ensureCurrent(): void
  guard(): Promise<void>
  source(id: string): ArchivedHistorySource
  download(sourceId: string, objectId: string): Promise<EncryptedArchiveObject>
  read(sourceId: string, objectId: string, binding: ArchiveObjectReadBinding): Promise<Uint8Array | undefined>
}

export function createArchivedHistoryWorkerClient(trustedScopeAuthority: unknown, host: ArchivedHistoryHost) {
  let worker: Worker | undefined
  let interrupt: (() => void) | undefined
  let disposed = false
  const closeWorker = () => { worker?.terminate(); worker = undefined }

  async function run<Result extends JobResult>(request: ArchivedHistoryRequest): Promise<Result> {
    if (disposed || interrupt) throw new Error("Archived history worker is unavailable")
    const active = worker ??= new Worker(new URL("./workspaceArchivedHistoryWorker.ts", import.meta.url),
      { type: "module", name: "workspace-archived-history" })
    const channel = new MessageChannel()
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<Result>((resolve, reject) => {
        const renew = () => {
          clearTimeout(deadline)
          deadline = setTimeout(() => reject(new Error("Archived history worker timed out")), 60_000)
        }
        renew()
        interrupt = () => reject(new Error("Archived history session closed"))
        active.onmessage = ({ data }: MessageEvent<ArchivedHistoryResponse>) => {
          if ("error" in data) reject(new Error(data.error))
          else resolve(data.result as Result)
        }
        active.onerror = event => {
          event.preventDefault()
          reject(new Error(event.message || "Archived history worker stopped"))
        }
        active.onmessageerror = () => reject(new Error("Archived history worker result could not be decoded"))
        channel.port1.onmessage = ({ data, ports: [reply] }: MessageEvent<ArchivedHistoryHostCall>) => {
          renew()
          if (reply) void answerHostCall(host, data, reply)
        }
        active.postMessage({ ...request, host: channel.port2, trustedScopeAuthority } satisfies ArchivedHistoryJob, [channel.port2])
      })
    } catch (error) {
      closeWorker()
      throw error
    } finally {
      clearTimeout(deadline)
      active.onmessage = null
      active.onerror = null
      active.onmessageerror = null
      interrupt = undefined
      channel.port1.close()
      channel.port2.close()
    }
  }

  return {
    list(sourceId: string, entityId: string, after?: string) {
      return run<ArchivedHistoryPage>({ kind: "archived-history-list", sourceId, entityId, after })
    },
    readVersion(sourceId: string, entityId: string, hash: string) {
      return run<ArchivedVersion>({ kind: "archived-history-version", sourceId, entityId, hash })
    },
    verifyParent(sourceId: string, parentId: string, baselineId: string, childEpoch: number) {
      return run<true>({ kind: "archived-history-parent", sourceId, parentId, baselineId, childEpoch })
    },
    dispose() { disposed = true; interrupt?.(); closeWorker() },
  }
}

async function answerHostCall(host: ArchivedHistoryHost, call: ArchivedHistoryHostCall, reply: MessagePort) {
  try {
    // Checks between local verification steps only need the current session.
    // Evidence reads and results exposed to the UI still recheck durable authority.
    if (call.kind === "guard") {
      host.ensureCurrent()
      reply.postMessage({ result: undefined } satisfies HistoryHostReply)
      return
    }
    await host.guard()
    const result = await readHostValue(host, call)
    await host.guard()
    reply.postMessage({ result } satisfies HistoryHostReply)
  } catch (error) {
    reply.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies HistoryHostReply)
  } finally { reply.close() }
}

function readHostValue(host: ArchivedHistoryHost, call: ArchivedHistoryHostCall) {
  if (call.kind === "source") return host.source(call.sourceId)
  if (call.kind === "download") return host.download(call.sourceId, call.objectId)
  if (call.kind === "read") return host.read(call.sourceId, call.objectId, call.binding)
}
