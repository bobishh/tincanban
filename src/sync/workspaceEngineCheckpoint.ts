import type { WorkspaceAuthority } from "@meta-uber/mesh-workspace"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredWorkspaceRevision, type WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspace } from "../vendor/browser-policy/tincanban_browser_policy.js"
import type { WorkspaceChangeAuthorization } from "./workspaceChangeProofStore"

export type WorkspaceEngineConfiguration = {
  localPerson: string
  localDevice: string
  localAccessEpoch: number
  mirror?: { scopeId: string; keyEpoch: number; key: number[]; history: Record<string, number[][]> }
  archiveAuthority?: unknown
}

export function readWorkspaceEngineDocument(checkpoint: WorkspaceEngineCheckpoint): Uint8Array {
  const result = evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditor" })
  if (!result.editorDocument) throw new Error("Workspace policy did not provide the editable document")
  return Uint8Array.from(result.editorDocument)
}

export async function readWorkspaceEngineCheckpoint(workspace: string) {
  if (typeof indexedDB === "undefined") return
  const database = await openWorkspaceJournal()
  const transaction = database.transaction("revisions", "readonly")
  const done = transactionDone(transaction)
  const saved = await requestResult(transaction.objectStore("revisions").get(workspace)) as StoredWorkspaceRevision | undefined
  await done
  return saved?.workspaceEngine
}

export async function readWorkspaceEngineAuthorizations(workspace: string, owner: WorkspaceAuthority) {
  const checkpoint = await readWorkspaceEngineCheckpoint(workspace)
  if (!checkpoint) return
  const { editorProofs } = evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes, { type: "inspectEditorEvidence" })
  if (!editorProofs) throw new Error("Workspace policy did not provide the signed journal evidence")
  return editorProofs.map(({ grant, ...proof }) => ({ ...proof, ...(grant ? { grant } : {}),
    ownerPublicKey: owner.publicKey, ownerCertificates: owner.certificates }))
}

export function readWorkspaceEngineArchiveSource(checkpoint: WorkspaceEngineCheckpoint) {
  const { editorDocument, archiveSourceReady } = evaluateWorkspaceCheckpoint(checkpoint.configuration, null, checkpoint.bytes,
    { type: "inspectArchiveSource" })
  if (!editorDocument || typeof archiveSourceReady !== "boolean") {
    throw new Error("Workspace engine did not provide its archive source.")
  }
  return { document: Uint8Array.from(editorDocument), fullyAdmitted: archiveSourceReady }
}

export function evaluateWorkspaceCheckpoint(config: string, snapshot: unknown, checkpoint: string | undefined, request: unknown) {
  const result = JSON.parse(evaluateWorkspace(config, JSON.stringify(snapshot), checkpoint, JSON.stringify(request),
    Date.now())) as { checkpoint: string; rejection?: string | null; editorDocument?: number[];
      editorProofs?: Array<Omit<WorkspaceChangeAuthorization, "ownerPublicKey" | "ownerCertificates">>;
      archiveSourceReady?: boolean }
  if (result.rejection) throw new Error(result.rejection)
  return result
}
