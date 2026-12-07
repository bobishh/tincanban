import { afterEach, expect, it, vi } from "vitest"
import { reactive } from "vue"
import type { PeerHistoryBackup } from "../product-replica"
import { publishRustyHistoryBackup, retainHistoryForReplicaDisconnect } from "./peerHistoryArchiveClient"
import { connectRustyHistoryBackupStorage, type RustyHistoryBackupRequest, type RustyHistoryBackupSource } from "./peerHistoryBackupWorkerOperation"
import type { HistoryWorkerRequest, HistoryWorkerResponse } from "./peerHistoryArchiveWorkerContract"
import { retainWorkspaceRecoveryArchives } from "./workspaceHistoryRecoveryArchives"

vi.mock("./workspaceHistoryRecoveryArchives", () => ({ retainWorkspaceRecoveryArchives: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

it("Given a failed Rusty archive worker, when publication retries, then only the new worker can obtain the guarded storage port", async () => {
  const archive: PeerHistoryBackup = { version: 1, keyEpoch: 1, entries: [] }
  const terminate = vi.fn()
  let attempts = 0
  vi.stubGlobal("window", {})
  vi.stubGlobal("Worker", class {
    onmessage?: (event: { data: HistoryWorkerResponse }) => void
    terminate = terminate
    postMessage(request: RustyHistoryBackupRequest) {
      if (++attempts === 1) throw new Error("Cannot send Rusty backup job")
      const storage = connectRustyHistoryBackupStorage(request.storage)
      void storage.guard().then(() => storage.prepare()).then(() => {
        this.onmessage?.({ data: { result: { rustyHistoryBackup: archive } } })
      }, error => this.onmessage?.({ data: { error: String(error) } }))
    }
  })
  const source = { personId: "owner", activeBaselineId: "current", config: { workspaceId: "board" } } as RustyHistoryBackupSource
  const storage = { guard: vi.fn(async () => {}), prepare: vi.fn(async () => ({ signed: "authority" })),
    download: vi.fn(), upload: vi.fn(), coverage: vi.fn(), aggregate: vi.fn() }
  await expect(publishRustyHistoryBackup(source, storage)).rejects.toThrow("Cannot send Rusty backup job")
  expect(storage.prepare).not.toHaveBeenCalled()
  await expect(publishRustyHistoryBackup(source, storage)).resolves.toEqual(archive)
  expect(storage.guard).toHaveBeenCalledOnce()
  expect(storage.prepare).toHaveBeenCalledOnce()
  expect(terminate).toHaveBeenCalledTimes(2)
})

it("Given an offline archive key is needed, when disconnect preparation fails and retries, then retain only the worker-verified source", async () => {
  const config = reactive<RustyHistoryBackupSource["config"]>({
    workspaceId: "board", origin: "https://rusty.example", scopeId: "scope", servicePublicKey: "public-key",
    readToken: "reader", writeToken: "writer", policyRevision: 1, keyEpoch: 2, contentKey: "active-key", cursor: 0,
    lastUploaded: "", historicalContentKeyVariants: { 1: ["old-key"] },
  })
  const guard = vi.fn()
  const requests: HistoryWorkerRequest[] = []
  const source = { kind: "archive-source" as const, id: "offline:current", workspaceId: "board", scopeId: "scope",
    keyEpoch: 1, key: "reading-key", roots: [], signedJson: "signed-baseline", authorityEvidence: {} }
  vi.stubGlobal("window", {})
  vi.stubGlobal("Worker", class {
    onmessage?: (event: { data: HistoryWorkerResponse }) => void
    terminate() {}
    postMessage(request: HistoryWorkerRequest) {
      requests.push(structuredClone(request))
      if (requests.length === 1) throw new Error("Rusty disconnect worker failed")
      this.onmessage?.({ data: { result: { offlineRustyHistory: { stageId: "stage", source } } } })
    }
  })

  await expect(retainHistoryForReplicaDisconnect(config, "owner", guard)).rejects.toThrow("Rusty disconnect worker failed")
  expect(retainWorkspaceRecoveryArchives).not.toHaveBeenCalled()
  await retainHistoryForReplicaDisconnect(config, "owner", guard)
  expect(requests).toEqual(Array(2).fill({ kind: "rusty-history-disconnect", config }))
  expect(retainWorkspaceRecoveryArchives).toHaveBeenCalledExactlyOnceWith("owner", "board", "stage", [source], guard)
})
