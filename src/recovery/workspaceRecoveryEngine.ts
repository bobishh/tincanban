import type { HistoryRecoveryRecord } from "./historyRecoveryArchive"
import type { StoredReceivedHistoryBaseline, StoredWorkspaceSnapshot } from "../storageJournal"
import type { WorkspaceRecoveryJournal } from "./workspaceHistoryRecoveryDecode"
import { createLocatedArchiveStore } from "@meta-uber/mesh-replication/history-archive-locators"
import { selectRecoveryAuthority } from "./workspaceRecoveryAuthority"
import { readPeerHistoryProofs } from "../product-replica/peerHistoryProofs"
import { fromBase64Url, toBase64Url, type LocalProfile } from "../domain/identity"
import { readStoredPeerHistoryProofs } from "./peerHistoryBaselineReceiver"
import { recoveryHistoryAncestors, recoverySnapshotHistoryBasis } from "./workspaceRecoveryHistoryBasis"
import type { WorkspaceWriteAuthorityEvidence } from "../product-replica/workspaceAdmission"
import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import { evaluateWorkspaceCheckpoint, workspaceEngineIdentityConfiguration } from "../runtime/workspaceEnginePolicy"

/** Admit original signed history without changing durable workspace state. */
export function recoverWorkspaceEngine(input: { workspaceId: string; bytes: Uint8Array;
  authority: WorkspaceWriteAuthorityEvidence; profile: Pick<LocalProfile, "identity" | "certificate">;
  proofs: unknown[]; baselines: WorkspaceHistoryBaseline[]; archiveAuthority?: unknown; accessEpoch?: number }) {
  const { currentOwner, currentEpoch, ...controls } = input.authority
  const configuration = JSON.stringify({ ...workspaceEngineIdentityConfiguration(input.profile, input.accessEpoch ?? currentEpoch),
    archiveAuthority: input.archiveAuthority })
  const result = evaluateWorkspaceCheckpoint(configuration, {
    snapshot: { ...controls, workspaceId: input.workspaceId, expectedCurrentOwner: currentOwner, document: Array.from(input.bytes) },
    proofs: input.proofs, baselines: input.baselines,
  }, undefined, { type: "recoverEditor" })
  if (!result.editorDocument || !result.editorHeads || !result.recoveryDecisions) throw new Error("Workspace recovery did not produce an admitted projection")
  const projection = evaluateWorkspaceCheckpoint(configuration, null, result.checkpoint, { type: "inspect" })
  if (!projection.state) throw new Error("Workspace recovery did not produce workspace metadata")
  return { configuration, checkpoint: result.checkpoint, document: Uint8Array.from(result.editorDocument), heads: result.editorHeads, state: projection.state,
    decisions: result.recoveryDecisions, historyBaselineId: result.historyBaselineId, reviewPending: result.reviewPending }
}

function assertOriginalSnapshot(workspaceId: string, snapshots: Array<{ id: string; value: unknown }>) {
  const row = snapshots.length === 1 ? snapshots[0] : undefined
  const snapshot = row?.value as { id?: unknown; workspaceId?: unknown; bytes?: unknown; savedAt?: unknown } | undefined
  if (row?.id !== workspaceId || snapshot?.id !== workspaceId || snapshot.workspaceId !== workspaceId ||
      !(snapshot.bytes instanceof Uint8Array) || typeof snapshot.savedAt !== "string" || !Number.isFinite(Date.parse(snapshot.savedAt))) {
    throw new Error("Recovery requires one original workspace snapshot")
  }
}

function readAuthorization(auxiliary: Map<string, unknown>) {
  const control = auxiliary.get("workspace-control/access") as { authorization?: { version?: unknown; records?: unknown; pages?: unknown; authority?: WorkspaceWriteAuthorityEvidence } } | undefined
  const bundle = control?.authorization
  const proofs = bundle?.version === 1 && Array.isArray(bundle.records) ? bundle.records :
    bundle?.version === 2 && Array.isArray(bundle.pages) && bundle.pages.every(Array.isArray) ? bundle.pages.flat() : undefined
  return { bundle, proofs }
}

/** Read original document and authorizations from a decoded recovery file. */
export function recoverWorkspaceEvidence(input: Omit<Parameters<typeof recoverWorkspaceEngine>[0], "bytes" | "proofs" | "authority"> & {
  authority: WorkspaceWriteAuthorityEvidence | null
  decoded: { journal: { snapshots: Array<{ id: string; value: unknown }> }; auxiliary: Map<string, unknown> }
}) {
  assertOriginalSnapshot(input.workspaceId, input.decoded.journal.snapshots)
  const bytes = input.decoded.auxiliary.get("workspace-source/raw")
  const { bundle, proofs } = readAuthorization(input.decoded.auxiliary)
  if (!(bytes instanceof Uint8Array) || !bytes.length || !proofs || !bundle?.authority?.genesisOwner) {
    throw new Error("Recovery requires original history and matching signed genesis")
  }
  const authority = selectRecoveryAuthority(input.authority, bundle.authority)
  return { ...recoverWorkspaceEngine({ ...input, authority, bytes, proofs }), authority }
}

/** Read only original archive objects needed by WorkspaceEngine; the engine verifies signed lineage. */
export async function recoveryEngineArchiveBaselines(journal: WorkspaceRecoveryJournal,
  snapshot: StoredWorkspaceSnapshot, records: HistoryRecoveryRecord[],
  ensureCurrent: () => void): Promise<WorkspaceHistoryBaseline[]> {
  const active = recoverySnapshotHistoryBasis(journal, snapshot)
  if (!active) return []
  if (records.length > 2_097_664) throw new Error("Recovery archive contains too many records")
  const ciphertext = new Map<string, Extract<HistoryRecoveryRecord, { kind: "encrypted-object" }>>()
  for (const record of records) {
    if (record.kind !== "encrypted-object") continue
    const key = `${record.scopeId}/${record.ciphertextId}`
    if (ciphertext.has(key)) throw new Error("Recovery archive ciphertext is ambiguous")
    ciphertext.set(key, record)
  }
  async function readBaseline(stored: StoredReceivedHistoryBaseline): Promise<WorkspaceHistoryBaseline> {
    ensureCurrent()
    const signed = toBase64Url(stored.signedJson)
    const baseline = (objects: Map<string, Uint8Array>) => ({ signed, document: toBase64Url(stored.document),
      objects: Object.fromEntries([...objects].map(([id, bytes]) => [id, toBase64Url(bytes)])) })
    if (stored.peerProofs) return baseline(readStoredPeerHistoryProofs(stored))
    const sources = records.filter((record): record is Extract<typeof record, { kind: "archive-source" }> =>
      record.kind === "archive-source" && record.workspaceId === stored.workspaceId && record.scopeId === stored.scopeId &&
      record.keyEpoch === stored.keyEpoch && record.signedJson === signed)
    if (!sources.length) throw new Error("Recovery archive has no matching original source")
    const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stored.signedJson)) as { payload?: { workspaceId?: unknown; historyEpoch?: unknown } }
    if (envelope.payload?.workspaceId !== stored.workspaceId || !Number.isSafeInteger(envelope.payload.historyEpoch)) {
      throw new Error("Recovery archive signature routing is malformed")
    }
    return baseline(await readSources(stored, sources, envelope.payload.historyEpoch))
  }

  async function readSources(stored: StoredReceivedHistoryBaseline, sources: Extract<HistoryRecoveryRecord, { kind: "archive-source" }>[],
    historyEpoch: unknown) {
    let lastFailure: unknown
    for (const source of sources) {
      ensureCurrent()
      const key = fromBase64Url(source.key)
      try {
        if (key.length !== 32 || toBase64Url(key) !== source.key) throw new Error("Invalid archive reading key")
        for (const root of source.roots) {
          if (root.context.workspaceId !== stored.workspaceId || root.context.historyEpoch !== historyEpoch || root.context.indexId !== "archive-locators") continue
          const store = createLocatedArchiveStore({ scopeId: source.scopeId, keyEpoch: source.keyEpoch, key }, root, {
            ensureCurrent, download: async id => {
              ensureCurrent()
              const record = ciphertext.get(`${source.scopeId}/${id}`)
              if (!record) throw new Error("Original archive ciphertext is unavailable")
              return structuredClone(record.object)
            },
          })
          try {
            const proofs = await readPeerHistoryProofs(stored.signedJson, { ensureCurrent,
              read: (id, binding) => store.read(id, 64 * 1024, binding) }, ensureCurrent)
            return proofs.objects
          } catch (error) { ensureCurrent(); lastFailure = error }
        }
      } catch (error) { ensureCurrent(); lastFailure = error } finally { key.fill(0) }
    }
    throw lastFailure ?? new Error("Recovery archive source cannot be read")
  }

  const baselines: WorkspaceHistoryBaseline[] = []
  for (const stored of [...recoveryHistoryAncestors(journal, active).reverse(), active]) baselines.push(await readBaseline(stored))
  return baselines
}
