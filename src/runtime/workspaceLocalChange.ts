import { markArchiveRequired } from "./workspaceEditorUpdate"
import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "../domain/model"
import { assertWorkspaceCapability, assertWorkspaceCommand, assertWorkspaceTransition, type WorkspaceRole } from "../domain/permissions"
import type { LocalProfile } from "../domain/identity"
import { executeCommand, executeReviewedWorkspaceChange, type Command, type ExecuteResult } from "../domain/commands"
import {
  prepareLocalChangeAuthorizations,
  localChangeAuthorityGrantHash,
  localWorkspaceAdmissionAuthority,
  workspaceRole,
} from "./changeAuthorization"
import type { WorkspaceTransactionContext } from "../storage"
import { assertWorkspaceWriteAuthorityAvailable, assertWorkspaceWritesAllowed } from "../stateWorkspaceWriteGuard"
import { meshTrace } from "../diagnostics/meshTrace"
import { matchesWorkspaceAdmissionAuthority } from "./authorityFingerprint"

export type WorkspaceWrite = { command: Command } | { reviewChangeHash: string }
type WorkerWrite = { beforeWrite(): Promise<void>; transactionId: string }

export async function commitWorkspaceWrite(doc: Automerge.Doc<WorkspaceDocumentV2>, write: WorkspaceWrite,
  profile: LocalProfile, transaction: WorkspaceTransactionContext, workerWrite?: WorkerWrite) {
  if ("command" in write) return commitAuthorizedCommand(doc, write.command, profile, transaction, workerWrite)
  const requireWriteAuthority = () => workerWrite ? assertWorkspaceWriteAuthorityAvailable(doc.id, profile.identity.personId)
    : assertWorkspaceWritesAllowed(doc.id, profile.identity.personId)
  await requireWriteAuthority()
  const role = await workspaceRole(doc, profile)
  ensureContentWrite(role)
  const { projectCausalReviewPatch } = await import("./workspaceReviewProjection")
  const evidence = await transaction.loadCausalEvidence()
  const patch = projectCausalReviewPatch(evidence, write.reviewChangeHash)
  const authorityGrantHash = await localChangeAuthorityGrantHash(doc.id, profile.identity.personId)
  const { localCommandSigningContext } = await import("./localCommandSigning")
  const signingContext = await localCommandSigningContext(doc, profile, async () => {
    await requireWriteAuthority()
    ensureContentWrite(await workspaceRole(doc, profile))
  })
  const result = await executeReviewedWorkspaceChange(doc, write.reviewChangeHash, patch, profile, authorityGrantHash, signingContext, workerWrite?.transactionId)
  if (!result.ok) throw new Error(`Review failed: [${result.error.code}] ${result.error.message}`)
  const created = result.value
  let persisted: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    assertWorkspaceTransition(role, doc, created.newDoc)
    persisted = await persistNewLocalChange(doc, created, profile, transaction, workerWrite?.beforeWrite)
    return persisted
  } finally { if (persisted !== created.newDoc) Automerge.free(created.newDoc) }
}

export async function commitAuthorizedCommand(
  doc: Automerge.Doc<WorkspaceDocumentV2>, command: Command,
  profile: LocalProfile,
  transaction: WorkspaceTransactionContext,
  workerCommand?: WorkerWrite,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  const requireWriteAuthority = workerCommand ? () => assertWorkspaceWriteAuthorityAvailable(doc.id, profile.identity.personId)
    : () => assertWorkspaceWritesAllowed(doc.id, profile.identity.personId)
  await requireWriteAuthority()
  const role = await workspaceRole(doc, profile)
  if (command.kind !== "setMemberAvatar") ensureContentWrite(role)
  assertWorkspaceCommand(role, doc, command)
  const authorityGrantHash = await localChangeAuthorityGrantHash(doc.id, profile.identity.personId, command.kind === "setMemberAvatar")
  const { localCommandSigningContext } = await import("./localCommandSigning")
  const signingContext = await localCommandSigningContext(doc, profile, async () => {
    await requireWriteAuthority()
    assertWorkspaceCommand(await workspaceRole(doc, profile), doc, command)
  })
  const result = await executeCommand(doc, command, profile, undefined, authorityGrantHash, signingContext, workerCommand?.transactionId)
  if (!result.ok) throw new Error(`Command failed: [${result.error.code}] ${result.error.message}`)
  const created = result.value
  try { return await persistNewLocalChange(doc, created, profile, transaction, workerCommand?.beforeWrite) }
  finally { Automerge.free(created.newDoc) }
}

type CreatedLocalChange = Extract<ExecuteResult, { ok: true }>['value']

async function persistNewLocalChange(
  base: Automerge.Doc<WorkspaceDocumentV2>, created: CreatedLocalChange,
  profile: LocalProfile,
  transaction: WorkspaceTransactionContext,
  beforeWrite?: () => Promise<void>,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  if (beforeWrite) await assertWorkspaceWriteAuthorityAvailable(base.id, profile.identity.personId)
  else await assertWorkspaceWritesAllowed(base.id, profile.identity.personId)
  const changeBytes = Automerge.getLastLocalChange(created.newDoc)
  if (!changeBytes) throw new Error("No change produced")
  const authorizations = await prepareLocalChangeAuthorizations(created.newDoc, profile, [created.receipt.changeHash], undefined, base)
  const { advanceWorkspaceEngine } = await import("./workspaceEngineJournal")
  if (typeof window !== "undefined") throw new Error("Workspace journal commits require a worker")
  const { checkpoint, document, archiveRequired } = await advanceWorkspaceEngine(transaction, base, profile, changeBytes, authorizations)
  const admitted = Automerge.load<WorkspaceDocumentV2>(document)
  try {
    await transaction.commitWorkspace({
      doc: admitted, bytes: document, checkpoint, archiveRequired, receipt: created.receipt,
      beforeWrite: async () => {
        const { fingerprint } = await localWorkspaceAdmissionAuthority(base)
        if (!matchesWorkspaceAdmissionAuthority(checkpoint.authorityFingerprint, fingerprint)) {
          throw new Error("Workspace authority changed during validation. Retry synchronization.")
        }
        await beforeWrite?.()
      },
    })
    if (archiveRequired) markArchiveRequired(admitted)
    tracePersistedLocalChange(base.id, created, admitted, changeBytes)
    return admitted
  } catch (error) {
    Automerge.free(admitted)
    throw error
  }
}

function tracePersistedLocalChange(workspaceId: string, created: CreatedLocalChange,
  doc: Automerge.Doc<WorkspaceDocumentV2>, changeBytes: Uint8Array): void {
  meshTrace("document.persisted", { workspaceId, recordId: created.receipt.changeHash, changeId: created.receipt.changeHash,
    phase: "local", component: "automerge", heads: Automerge.getHeads(doc), bytes: changeBytes.byteLength })
}

function ensureContentWrite(role: WorkspaceRole): void {
  if (role === "visitor") assertWorkspaceCapability(role, "content.write")
}
