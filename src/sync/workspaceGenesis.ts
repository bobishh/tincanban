import { free, from, save } from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { initialWorkspaceAdmission } from "../stateCausalAdmission"
import type { WorkspaceStorage } from "../storage"
import { recordGenesisAuthority } from "./changeAuthorization"
import { initializeWorkspaceEngine } from "./workspaceEngineJournal"

export type WorkspaceGenesisSource = { kind: "new" | "copy"; document: WorkspaceDocumentV2 }

export async function persistWorkspaceGenesis(workspaceId: string, source: WorkspaceGenesisSource, profile: LocalProfile,
  storage: WorkspaceStorage, beforeWrite?: () => Promise<void>) {
  if (typeof window === "undefined") {
    const doc = source.kind === "copy"
      ? await forkWorkspace(source.document, workspaceId, profile.identity.personId)
      : from(source.document)
    if (doc.id !== workspaceId || doc.ownerPersonId !== profile.identity.personId) {
      free(doc)
      throw new Error("Workspace genesis does not match the requested owner")
    }
    try {
      const authorizations = await recordGenesisAuthority(doc, profile)
      const evidence = await initialWorkspaceAdmission(doc, profile, authorizations)
      const workspaceEngine = await initializeWorkspaceEngine(doc, profile, authorizations)
      await storage.withWorkspaceTransaction(workspaceId, async transaction => {
        if (transaction.capturedFrontier || await transaction.readWorkspaceBasisSnapshot()) throw new Error("Workspace already exists")
        await transaction.commitWorkspace(doc, save(doc), authorizations, undefined, evidence, undefined, undefined, beforeWrite, workspaceEngine)
      })
      return doc
    } catch (error) {
      free(doc)
      throw error
    }
  }
  throw new Error("Workspace genesis requires a worker")
}

async function forkWorkspace(source: WorkspaceDocumentV2, id: string, owner: string) {
  const { forkWorkspaceDocumentV2 } = await import("../domain/forkWorkspaceDocument")
  const copied = forkWorkspaceDocumentV2(source, id, owner)
  if (!copied.ok) throw new Error(copied.error.message)
  return copied.value
}
