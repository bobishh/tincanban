import type { WorkspaceAuthority } from "@meta-uber/mesh-workspace"
import { openWorkspaceJournal, requestResult, transactionDone, type StoredWorkspaceRevision, type WorkspaceEngineCheckpoint } from "../storageJournal"
import { evaluateWorkspaceCheckpoint } from "./workspaceEnginePolicy"

export { readWorkspaceEngineDocument, type WorkspaceEngineConfiguration } from "./workspaceEnginePolicy"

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
