import { afterEach, expect, it, vi } from "vitest"
import type { ArchiveObjectReadBinding } from "@meta-uber/mesh-replication/history-archive"
import { exportWorkspaceRecoveryInWorker } from "./historyRecoveryExportClient"
import type { RecoveryExportInput, RecoveryExportWorkerReply, RecoveryExportWorkerRequest } from "./historyRecoveryExportWorker"

afterEach(() => vi.unstubAllGlobals())

it("Given concurrent peer reads from a backup worker, when they complete out of order, then each response retains its request identity", async () => {
  const first = Promise.withResolvers<Uint8Array>()
  const second = Promise.withResolvers<Uint8Array>()
  const binding = { objectKind: "page" } as ArchiveObjectReadBinding
  const readPeer = vi.fn((baselineId: string) => baselineId === "base-a" ? first.promise : second.promise)
  const replies: RecoveryExportWorkerRequest[] = []
  const terminated = vi.fn()
  const file = new Blob(["backup"])
  vi.stubGlobal("Worker", class {
    onmessage?: (event: { data: RecoveryExportWorkerReply }) => void
    terminate = terminated
    postMessage(request: RecoveryExportWorkerRequest) {
      if (request.kind === "export-workspace-recovery") {
        this.onmessage?.({ data: { kind: "bridge-call", id: 1, call: { kind: "peer", baselineId: "base-a", objectId: "first", binding } } })
        this.onmessage?.({ data: { kind: "bridge-call", id: 2, call: { kind: "peer", baselineId: "base-b", objectId: "second", binding } } })
        return
      }
      replies.push(request)
      if (replies.length === 2) this.onmessage?.({ data: { kind: "complete", result: { file, manifest: {} as never } } })
    }
  })
  const exporting = exportWorkspaceRecoveryInWorker({ seed: new Uint8Array(32) } as RecoveryExportInput, {
    ensureCurrent: () => {}, evidence: (async function* () {})(), download: async () => undefined,
    readPeer, readPeerBaseline: async () => undefined, readPeerDocument: async () => undefined,
    missingAttachments: () => [], verifySource: async () => {},
  })
  await vi.waitFor(() => expect(readPeer).toHaveBeenCalledTimes(2))
  second.resolve(Uint8Array.of(2))
  await vi.waitFor(() => expect(replies).toHaveLength(1))
  first.resolve(Uint8Array.of(1))
  await expect(exporting).resolves.toMatchObject({ file })
  expect(readPeer.mock.calls).toEqual([["base-a", "first", binding], ["base-b", "second", binding]])
  expect(replies).toEqual([
    { kind: "bridge-reply", id: 2, value: Uint8Array.of(2) },
    { kind: "bridge-reply", id: 1, value: Uint8Array.of(1) },
  ])
  expect(terminated).toHaveBeenCalledOnce()
})
