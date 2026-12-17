import { fromBase64Url } from "../domain/identity"
import type { StoredReceivedHistoryBaseline, WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspaceCheckpoint, evaluateWorkspaceCheckpointInWorker } from "../runtime/workspaceEnginePolicy"
import initPolicy from "../vendor/browser-policy/tincanban_browser_policy.js"

const decoder = new TextDecoder("utf-8", { fatal: true })

type BaselineEnvelope = { payload: { workspaceId: string; baselineId: string; previousBaselineId?: string | null;
  storage?: { authority: Record<string, unknown> & { scopeId: string }; keyEpoch: number } } }

function baselineEnvelope(signed: Uint8Array, workspace: string): BaselineEnvelope["payload"] {
  const { payload } = JSON.parse(decoder.decode(signed)) as BaselineEnvelope
  if (payload?.workspaceId !== workspace || !/^[A-Za-z0-9_-]{43}$/.test(payload.baselineId)) {
    throw new Error("Workspace archive does not match the retained workspace.")
  }
  return payload
}

/** Present exact checkpoint archive evidence to readers without writing a second copy. */
export async function readWorkspaceEngineHistoryRows(workspace: string, checkpoint: WorkspaceEngineCheckpoint | undefined,
  savedAt = "1970-01-01T00:00:00.000Z"): Promise<StoredReceivedHistoryBaseline[]> {
  if (!checkpoint) return []
  const request = { type: "inspectHistoryLineage" }
  const inWorker = typeof window === "undefined"
  if (inWorker) await initPolicy()
  const { historyLineage: lineage } = inWorker
    ? evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes, request)
    : await evaluateWorkspaceCheckpointInWorker(checkpoint.configuration, null, checkpoint.bytes, request)
  if (!lineage) throw new Error("WorkspaceEngine did not provide the saved archive lineage")
  return lineage.map(baseline => {
    const signedJson = fromBase64Url(baseline.signed)
    const { baselineId, previousBaselineId, storage } = baselineEnvelope(signedJson, workspace)
    const row = { id: `${workspace}:baseline:${baselineId}`, stageId: baselineId, baselineId, workspaceId: workspace,
      state: "active" as const, signedJson, document: fromBase64Url(baseline.document), encryptedObjects: [],
      peerProofs: { version: 1 as const, objects: Object.entries(baseline.objects).map(([objectId, bytes]) =>
        ({ objectId, bytes: fromBase64Url(bytes) })) },
      previousBaselineId: previousBaselineId ?? undefined, createdAt: savedAt,
    }
    return storage ? { ...row, scopeId: storage.authority.scopeId, keyEpoch: storage.keyEpoch, pinnedStorage: storage.authority } : row
  })
}
