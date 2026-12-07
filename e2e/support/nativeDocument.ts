import { load } from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../../src/domain/model"
import { readWorkspaceBytesInWorker, readWorkspaceEditorSnapshotInWorker } from "../../src/sync/workspaceDocumentWorkerClient"

export async function readFixtureWorkspace(workspaceId: string) {
  const saved = await readWorkspaceEditorSnapshotInWorker(workspaceId)
  return saved && { doc: saved.document, heads: saved.heads }
}

/** Snapshot used only to construct or inspect persisted CRDT evidence in a test. */
export async function readNativeFixtureDocument(workspaceId: string) {
  const bytes = await readWorkspaceBytesInWorker(workspaceId, "admitted")
  if (!bytes) throw new Error("The test workspace has no admitted snapshot")
  return load<WorkspaceDocumentV2>(bytes)
}
