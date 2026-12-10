import type { WorkspaceHistoryBaseline } from "@meta-uber/mesh-workspace"
import { fromBase64Url, toBase64Url } from "../domain/identity"
import type { StoredReceivedHistoryBaseline, WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspace } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { readWorkspaceSigningAuthority } from "./workspaceSigningAuthority"
import type { WorkspaceEngineConfiguration } from "./workspaceEngineCheckpoint"

const decoder = new TextDecoder("utf-8", { fatal: true })
export type WorkspaceHistoryFrontierProofs = Map<string, Map<string, Uint8Array>>

type BaselineEnvelope = { payload: { workspaceId: string; baselineId: string; previousBaselineId?: string | null;
  storage?: { authority: Record<string, unknown> & { scopeId: string }; keyEpoch: number } } }

function baselineEnvelope(signed: Uint8Array, workspace: string): BaselineEnvelope["payload"] {
  const { payload } = JSON.parse(decoder.decode(signed)) as BaselineEnvelope
  if (payload?.workspaceId !== workspace || !/^[A-Za-z0-9_-]{43}$/.test(payload.baselineId)) {
    throw new Error("Workspace archive does not match the retained workspace.")
  }
  return payload
}

/** Reuse the retained verified archive objects, including the signed ancestor chain. */
export async function workspaceEngineHistoryLineage(workspace: string,
  head: StoredReceivedHistoryBaseline, rows: StoredReceivedHistoryBaseline[], ensureCurrent: () => void,
  frontierProofs?: WorkspaceHistoryFrontierProofs): Promise<WorkspaceHistoryBaseline[]> {
  const byId = new Map(rows.filter(row => row.workspaceId === workspace && row.baselineId && row.state !== "staged")
    .map(row => [row.baselineId!, row]))
  const lineage: StoredReceivedHistoryBaseline[] = []
  const seen = new Set<string>()
  for (let row: StoredReceivedHistoryBaseline | undefined = head; row;) {
    const { baselineId, previousBaselineId } = baselineEnvelope(row.signedJson, workspace)
    if (seen.has(baselineId) || seen.size >= 256) throw new Error("Workspace archive lineage is invalid.")
    seen.add(baselineId)
    lineage.push(row)
    row = previousBaselineId ? byId.get(previousBaselineId) : undefined
    if (previousBaselineId && !row) throw new Error("A signed ancestor of the workspace archive is missing.")
  }

  const packages: WorkspaceHistoryBaseline[] = []
  for (const row of lineage.reverse()) {
    ensureCurrent()
    const proofs = row.peerProofs
    if (!proofs) throw new Error("Workspace archive is missing its verified proof objects.")
    const objects = new Map(proofs.objects.map(({ objectId, bytes }) => [objectId, bytes]))
    for (const [objectId, bytes] of frontierProofs?.get(row.baselineId!) ?? []) objects.set(objectId, bytes)
    packages.push({ signed: toBase64Url(row.signedJson), document: toBase64Url(row.document),
      objects: Object.fromEntries([...objects].map(([objectId, bytes]) => [objectId, toBase64Url(bytes)])) })
  }
  return packages
}

export async function activateWorkspaceEngineHistory(checkpoint: WorkspaceEngineCheckpoint, workspace: string,
  head: StoredReceivedHistoryBaseline, rows: StoredReceivedHistoryBaseline[], ensureCurrent: () => void,
  frontierProofs?: WorkspaceHistoryFrontierProofs) {
  const config = JSON.parse(checkpoint.configuration) as WorkspaceEngineConfiguration
  const { authority, invalid } = await readWorkspaceSigningAuthority(workspace)
  const archiveAuthority = authority?.scopeAuthoritySnapshot
  if (invalid || !archiveAuthority) throw new Error("Workspace archive requires its signed authority.")
  const baselines = await workspaceEngineHistoryLineage(workspace, head, rows, ensureCurrent, frontierProofs)
  const configuration = JSON.stringify({ ...config, archiveAuthority })
  ensureCurrent()
  const result = JSON.parse(evaluateWorkspace(configuration, "null", checkpoint.bytes,
    JSON.stringify({ type: "dispatch", event: { type: "historyLineage", baselines } }), Date.now())) as
      { checkpoint: string; rejection?: string | null }
  if (result.rejection) throw new Error(result.rejection)
  return { ...checkpoint, bytes: result.checkpoint, configuration }
}

/** Project SDK-verified peer evidence into the repository used by the archive reader. */
export function workspaceEngineHistoryRows(workspace: string, lineage: WorkspaceHistoryBaseline[]): StoredReceivedHistoryBaseline[] {
  return lineage.map(baseline => {
    const signedJson = fromBase64Url(baseline.signed)
    const { baselineId, previousBaselineId, storage } = baselineEnvelope(signedJson, workspace)
    const row = { id: `${workspace}:baseline:${baselineId}`, stageId: baselineId, baselineId, workspaceId: workspace,
      state: "active" as const, signedJson, document: fromBase64Url(baseline.document), encryptedObjects: [],
      peerProofs: { version: 1 as const, objects: Object.entries(baseline.objects).map(([objectId, bytes]) =>
        ({ objectId, bytes: fromBase64Url(bytes) })) },
      expectedSnapshot: null, previousBaselineId: previousBaselineId ?? undefined, createdAt: new Date().toISOString(),
    }
    return storage ? { ...row, scopeId: storage.authority.scopeId, keyEpoch: storage.keyEpoch, pinnedStorage: storage.authority } : row
  })
}
