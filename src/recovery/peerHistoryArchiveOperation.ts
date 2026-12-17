import { fetchWorkspaceHistoryBaselineEvidence, type WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import { initializePolicyBrowserRuntime } from "../iroh"
import type { CapturedArchiveObject } from "../runtime/workspaceHistoryPublication"
import type { HistoryRecoveryArchiveSource, HistoryRecoveryEvidencePart, HistoryRecoveryManifest, HistoryRecoveryRecord } from "./historyRecoveryArchive"
import type { IdentityDeviceRecoveryFile } from "../app/identity/identityDeviceRecoveryCodec"
import type { EncryptedArchiveObject } from "@meta-uber/mesh-replication/history-archive-crypto"

export type HistoryRecoveryExportJob = { workspaceId: string; sources: HistoryRecoveryArchiveSource[]; port: MessagePort;
  file?: { identityRecovery: IdentityDeviceRecoveryFile; seed: Uint8Array } }
export type HistoryRecoveryExportResult = { manifest: HistoryRecoveryManifest; file?: Blob }
export type HistoryRecoveryPortRequest = { kind: "guard" | "next" | "coverage" }
  | { kind: "write"; record: HistoryRecoveryRecord }
  | { kind: "download"; source: HistoryRecoveryArchiveSource; id: string }
type HistoryRecoveryCoverage = { attachments: string[]; peers: Array<{ baselineId: string; objectId: string }> }

export function createHistoryRecoveryPort(port: MessagePort) {
  let nextId = 0
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  port.onmessage = ({ data }: MessageEvent<{ requestId: number; value?: unknown; error?: string }>) => {
    const entry = pending.get(data.requestId)
    if (!entry) return
    pending.delete(data.requestId)
    if (data.error) entry.reject(new Error(data.error))
    else entry.resolve(data.value)
  }
  port.onmessageerror = () => {
    for (const entry of pending.values()) entry.reject(new Error("Recovery export response could not be decoded"))
    pending.clear()
  }
  return <T>(message: HistoryRecoveryPortRequest): Promise<T> => new Promise<T>((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve: value => resolve(value as T), reject })
    try { port.postMessage({ ...message, requestId: id }) } catch (error) { pending.delete(id); reject(error) }
  })
}

/** Execute recovery traversal and encryption in the existing archive worker. */
export async function executeHistoryRecoveryExport(job: HistoryRecoveryExportJob): Promise<HistoryRecoveryExportResult> {
  const { port } = job
  const request = createHistoryRecoveryPort(port)
  let coverage: HistoryRecoveryCoverage = { attachments: [], peers: [] }
  async function* evidence(): AsyncGenerator<HistoryRecoveryEvidencePart> {
    for (;;) {
      const next = await request<IteratorResult<HistoryRecoveryEvidencePart>>({ kind: "next" })
      if (next.done) { coverage = await request<HistoryRecoveryCoverage>({ kind: "coverage" }); return }
      yield next.value
    }
  }
  try {
    const { exportHistoryRecoveryArchive } = await import("./historyRecoveryArchive")
    const writer = job.file ? await (await import("./historyRecoveryFile")).createHistoryRecoveryFileWriter({
      workspaceId: job.workspaceId, identityRecovery: job.file.identityRecovery, seed: job.file.seed,
    }) : undefined
    const manifest = await exportHistoryRecoveryArchive(job.workspaceId, job.sources, {
      ensureCurrent: () => request<void>({ kind: "guard" }),
      write: writer ? record => writer.write(record) : record => request<void>({ kind: "write", record }),
      download: (source, id) => request<EncryptedArchiveObject | undefined>({ kind: "download", source, id }),
      evidence: evidence(), unavailableAttachments: () => coverage.attachments, unavailablePeerObjects: () => coverage.peers,
    })
    await request<void>({ kind: "guard" })
    const file = await writer?.finish()
    await request<void>({ kind: "guard" })
    return file ? { manifest, file } : { manifest }
  } finally { job.file?.seed.fill(0); port.close() }
}

export type HistoryArchiveJob = { kind: "prepare"; retainFor?: string; configuration: string; checkpoint: string; request: string }
  | { kind: "covered"; configuration: string; checkpoint: string; request: string; coverage: string; objects: Map<string, string> }
export type HistoryArchiveResult = { proposal: { kind: string; workspaceId: string; baselineId: string }; document: string;
  objects?: CapturedArchiveObject[] }

/** Keep local originals in the worker. Only signed activation can advance the checkpoint. */
export async function executeHistoryArchiveJob(job: HistoryArchiveJob, guard: () => void): Promise<HistoryArchiveResult> {
  await initializePolicyBrowserRuntime()
  const policy = await import("../vendor/browser-policy/tincanban_browser_policy.js") as unknown as {
    prepareWorkspaceArchive(config: string, checkpoint: string, request: string,
      sink: (id: string, bytes: Uint8Array, binding: string) => void, guard: () => void, now: number): string
    prepareCoveredWorkspaceArchive(config: string, checkpoint: string, request: string, coverage: string,
      objects: Map<string, string>, guard: () => void, now: number): string }
  guard()
  if (job.kind === "covered") return JSON.parse(policy.prepareCoveredWorkspaceArchive(job.configuration, job.checkpoint,
    job.request, job.coverage, job.objects, guard, Date.now())) as HistoryArchiveResult
  const { MAX_BYTES, MAX_OBJECTS, MAX_ARCHIVE_OBJECT_BYTES, retainLocalPeerHistoryArchive } = await import("./workspacePeerHistoryRecoveryObjects")
  const objects: CapturedArchiveObject[] = [], seen = new Map<string, Uint8Array>()
  let total = 0, count = 0
  const result = JSON.parse(policy.prepareWorkspaceArchive(job.configuration, job.checkpoint, job.request,
    (id, value, encodedBinding) => {
      guard()
      if (++count > MAX_OBJECTS || value.byteLength > MAX_ARCHIVE_OBJECT_BYTES) throw new Error("Archive capture exceeds local limit")
      const previous = seen.get(id)
      if (previous && (previous.length !== value.length || previous.some((byte, index) => byte !== value[index]))) throw new Error("Archive object changed during capture")
      const bytes = previous ?? Uint8Array.from(value)
      if (!previous) {
        total += bytes.length
        if (total > MAX_BYTES) throw new Error("Archive capture exceeds local limit")
        seen.set(id, bytes)
      }
      if (!job.retainFor) objects.push({ id, bytes, binding: JSON.parse(encodedBinding) as CapturedArchiveObject["binding"] })
    }, guard, Date.now())) as HistoryArchiveResult
  guard()
  if (!job.retainFor) return { ...result, objects }
  await retainLocalPeerHistoryArchive(job.retainFor, result.proposal.workspaceId, result.proposal.baselineId, seen, guard)
  return result
}

export type ArchiveRetention = { personId: string; workspaceId: string; baselineId: string;
  baseline: WorkspaceHistoryBaseline; objects?: Map<string, Uint8Array> }

/** Retain verified originals before the caller activates the new checkpoint. */
export async function retainArchive(input: ArchiveRetention, guard: () => void) {
  const { personId, workspaceId, baselineId, baseline, objects } = input
  const { retainLocalPeerHistoryArchive, readPeerHistoryRecoveryObject } = await import("./workspacePeerHistoryRecoveryObjects")
  const verified = await fetchWorkspaceHistoryBaselineEvidence(baseline, async id => objects
    ? objects.get(id) : readPeerHistoryRecoveryObject(personId, workspaceId, baselineId, id, guard), async () => guard())
  if (objects) await retainLocalPeerHistoryArchive(personId, workspaceId, baselineId, objects, guard)
  return { verified }
}
