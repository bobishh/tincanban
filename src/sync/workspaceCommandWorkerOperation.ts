import { free } from "@automerge/automerge/slim"
import type { LocalProfile } from "../domain/identity"
import { WorkspaceIdentityStorage } from "../storage"
import { prepareLocalDeltaAdmission } from "../stateDeltaAdmission"
import { commitWorkspaceWrite, type WorkspaceWrite } from "../stateLocalChangePersistence"
import { requestWorkspaceCommitGuard } from "./workspaceCommitGuard"
import { createWorkspaceEditorSnapshot, createWorkspaceEditorUpdate, type WorkspaceEditorUpdate } from "./workspaceEditorUpdate"
import type { WorkspaceGenesisSource } from "./workspaceGenesis"
// Load the lazy editor dependencies while opening the worker, so a warm board can edit offline.
import "../domain/commandCardLayout"
import "./localCommandSigning"
import "./workspaceAccess"
import "./workspaceAdmissionReuse"
import "./workspaceLocalCommit"
import "./workspaceSigning"

export type WorkspaceCommandInput = WorkspaceWrite & { workspaceId: string; profile: LocalProfile; transactionId: string }
export type WorkspaceCommandRequest = WorkspaceCommandInput & { kind: "stored-workspace-command"; guard: MessagePort }
export type WorkspaceGenesisRequest = { kind: "workspace-genesis"; workspaceId: string; source: WorkspaceGenesisSource;
  profile: LocalProfile; guard: MessagePort }
const storageByIdentity = new Map<string, WorkspaceIdentityStorage>()

function commandStorage(profile: LocalProfile) {
  const personId = profile.identity.personId
  let storage = storageByIdentity.get(personId)
  if (!storage) {
    storageByIdentity.clear()
    storage = new WorkspaceIdentityStorage(personId)
    storageByIdentity.set(personId, storage)
  }
  return storage
}

export async function createWorkspaceInStorage({ workspaceId, source, profile, guard }: WorkspaceGenesisRequest) {
  try {
    await requestWorkspaceCommitGuard(guard, false)
    const storage = commandStorage(profile)
    const { persistWorkspaceGenesis } = await import("./workspaceGenesis")
    const doc = await persistWorkspaceGenesis(workspaceId, source, profile, storage,
      async () => { await requestWorkspaceCommitGuard(guard, true) })
    try { return createWorkspaceEditorSnapshot(doc, await storage.readWorkspaceRevision(workspaceId)) }
    finally { free(doc) }
  } finally { guard.close() }
}

export async function executeStoredWorkspaceCommand(request: WorkspaceCommandRequest): Promise<WorkspaceEditorUpdate> {
  const { workspaceId, profile, transactionId, guard } = request
  const storage = commandStorage(profile)
  const checkSession = (writing: boolean) => requestWorkspaceCommitGuard(guard, writing, "workspace-changes")
  try {
    await checkSession(false)
    if ("command" in request) await prepareLocalDeltaAdmission(workspaceId, storage, profile)
    return await storage.withWorkspaceTransaction(workspaceId, async transaction => {
      const base = (await transaction.loadWorkspaceDoc())?.doc
      if (!base) throw new Error("Workspace not hydrated")
      try {
        const receipt = await storage.getReceipt(workspaceId, transactionId)
        const doc = receipt ? base : await commitWorkspaceWrite(base, request, profile, transaction,
          { transactionId, beforeWrite: async () => { await checkSession(true) } })
        try {
          const revision = await storage.readWorkspaceRevision(workspaceId)
          return createWorkspaceEditorUpdate(doc, revision, await checkSession(false))
        } finally { if (doc !== base) free(doc) }
      } finally { free(base) }
    })
  } finally { guard.close() }
}
