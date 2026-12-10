import * as Automerge from "@automerge/automerge/slim"
import type { WorkspaceDocumentV2 } from "./domain/model"
import { assertWorkspaceCapability, assertWorkspaceCommand, assertWorkspaceTransition, type WorkspaceRole } from "./domain/permissions"
import type { LocalProfile } from "./domain/identity"
import { executeCommand, executeReviewedWorkspaceChange, type Command, type ExecuteResult } from "./domain/commands"
import {
  prepareLocalChangeAuthorizations,
  localChangeAuthorityGrantHash,
  localWorkspaceAdmissionAuthority,
  workspaceRole,
} from "./sync/changeAuthorization"
import type { WorkspaceTransactionContext } from "./storage"
import { assertWorkspaceWriteAuthorityAvailable, assertWorkspaceWritesAllowed } from "./stateWorkspaceWriteGuard"
import { persistDeltaCommand } from "./stateDeltaAdmission"
import { canReuseAdmittedDocument } from "./sync/localAdmissionReuse"
import { meshTrace } from "./sync/meshTrace"
import type { LocalSnapshotCommit, VerifiedMigrationFrontier } from "./sync/workspaceLocalCommit"

export type WorkspaceWrite = { command: Command } | { reviewChangeHash: string }
type WorkerWrite = { beforeWrite(): Promise<void>; transactionId: string }

export async function commitWorkspaceWrite(doc: Automerge.Doc<WorkspaceDocumentV2>, write: WorkspaceWrite,
  profile: LocalProfile, transaction: WorkspaceTransactionContext, workerWrite?: WorkerWrite) {
  if ("command" in write) return commitAuthorizedCommand(doc, write.command, profile, transaction, undefined, workerWrite)
  const requireWriteAuthority = () => workerWrite ? assertWorkspaceWriteAuthorityAvailable(doc.id, profile.identity.personId)
    : assertWorkspaceWritesAllowed(doc.id)
  await requireWriteAuthority()
  const role = await workspaceRole(doc, profile)
  ensureContentWrite(role)
  const patch = await readReviewPatch(transaction, write.reviewChangeHash)
  const authorityGrantHash = await localChangeAuthorityGrantHash(doc.id, profile.identity.personId)
  const { localCommandSigningContext } = await import("./sync/localCommandSigning")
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
    persisted = await persistNewLocalChange(doc, created, profile, write.reviewChangeHash, undefined, transaction, undefined, workerWrite?.beforeWrite)
    return persisted
  } finally { if (persisted !== created.newDoc) Automerge.free(created.newDoc) }
}

async function readReviewPatch(transaction: WorkspaceTransactionContext, changeHash: string) {
  if (typeof window === "undefined") {
    const { projectCausalReviewPatch } = await import("./sync/workspaceReviewProjection")
    return projectCausalReviewPatch(await transaction.loadCausalEvidence(), changeHash)
  }
  throw new Error("Review requires a workspace worker")
}

export function commitVerifiedWorkspaceMigration(doc: Automerge.Doc<WorkspaceDocumentV2>, profile: LocalProfile,
  transaction: WorkspaceTransactionContext, frontier: VerifiedMigrationFrontier) {
  return commitAuthorizedCommand(doc, { kind: "migrateWorkspaceFormat" }, profile, transaction, frontier)
}

export async function commitAuthorizedCommand(
  doc: Automerge.Doc<WorkspaceDocumentV2>, command: Command,
  profile: LocalProfile,
  transaction: WorkspaceTransactionContext,
  migrationFrontier?: VerifiedMigrationFrontier,
  workerCommand?: WorkerWrite,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  const requireWriteAuthority = migrationFrontier || workerCommand ? () => assertWorkspaceWriteAuthorityAvailable(doc.id, profile.identity.personId)
    : () => assertWorkspaceWritesAllowed(doc.id)
  await requireWriteAuthority()
  const role = await workspaceRole(doc, profile)
  if (command.kind !== "setMemberAvatar") ensureContentWrite(role)
  assertWorkspaceCommand(role, doc, command)
  const authorityGrantHash = await localChangeAuthorityGrantHash(doc.id, profile.identity.personId, command.kind === "setMemberAvatar")
  const { localCommandSigningContext } = await import("./sync/localCommandSigning")
  const signingContext = await localCommandSigningContext(doc, profile, async () => {
    await requireWriteAuthority()
    assertWorkspaceCommand(await workspaceRole(doc, profile), doc, command)
  })
  const result = await executeCommand(doc, command, profile, undefined, authorityGrantHash, signingContext, workerCommand?.transactionId)
  if (!result.ok) throw new Error(`Command failed: [${result.error.code}] ${result.error.message}`)
  const created = result.value
  let persisted: Automerge.Doc<WorkspaceDocumentV2> | undefined
  try {
    persisted = await persistNewLocalChange(doc, created, profile, undefined, role, transaction, migrationFrontier, workerCommand?.beforeWrite)
    return persisted
  } finally { if (workerCommand && persisted !== created.newDoc) Automerge.free(created.newDoc) }
}

type CreatedLocalChange = Extract<ExecuteResult, { ok: true }>['value']

async function persistNewLocalChange(
  base: Automerge.Doc<WorkspaceDocumentV2>, created: CreatedLocalChange,
  profile: LocalProfile, reviewedChangeHash: string | undefined,
  localRole: WorkspaceRole | undefined, transaction: WorkspaceTransactionContext, migrationFrontier?: VerifiedMigrationFrontier,
  beforeWrite?: () => Promise<void>,
): Promise<Automerge.Doc<WorkspaceDocumentV2>> {
  if (migrationFrontier || beforeWrite) await assertWorkspaceWriteAuthorityAvailable(base.id, profile.identity.personId)
  else await assertWorkspaceWritesAllowed(base.id)
  const changeBytes = Automerge.getLastLocalChange(created.newDoc)
  if (!changeBytes) throw new Error("No change produced")
  const authorizations = await prepareLocalChangeAuthorizations(created.newDoc, profile, [created.receipt.changeHash], undefined, base)
  const { advanceWorkspaceEngine } = await import("./sync/workspaceEngineJournal")
  const workspaceEngine = await advanceWorkspaceEngine(transaction, base, profile, changeBytes, authorizations)
  const command = { receipt: created.receipt, changeBytes, proof: created.proof }
  if (workspaceEngine) {
    if (typeof window === "undefined") {
      const { checkpoint, document } = workspaceEngine
      const admitted = Automerge.load<WorkspaceDocumentV2>(document)
      try {
        const evidence = reviewedChangeHash ? await import("./sync/workspaceLocalCommit")
          .then(async ({ appendJournalReview }) => appendJournalReview(base, command, reviewedChangeHash,
            authorizations, await transaction.loadCausalEvidence())) : undefined
        await transaction.commitWorkspace(admitted, document, authorizations, command, evidence, undefined, undefined, async () => {
          if ((await localWorkspaceAdmissionAuthority(base, profile)).fingerprint !== checkpoint.authorityFingerprint) {
            throw new Error("Workspace authority changed during validation. Retry synchronization.")
          }
          await beforeWrite?.()
        }, checkpoint)
        tracePersistedLocalChange(base.id, created, admitted, changeBytes)
        return admitted
      } catch (error) {
        Automerge.free(admitted)
        throw error
      }
    }
    throw new Error("Workspace journal commits require a worker")
  }
  const deltaDoc = migrationFrontier ? undefined : await persistDeltaCommand(base, created, changeBytes, authorizations, profile, transaction,
    localRole, reviewedChangeHash, beforeWrite)
  if (deltaDoc) {
    tracePersistedLocalChange(base.id, created, deltaDoc, changeBytes)
    return deltaDoc
  }
  const input = { command, authorizations, profile: { identity: profile.identity, certificate: profile.certificate }, reviewedChangeHash, migrationFrontier }
  const authorizedDoc = await persistNativeLocalSnapshot(base, created.newDoc, input, transaction, beforeWrite)
  if (authorizedDoc === created.newDoc && reviewedChangeHash === undefined) {
    (await import("./sync/workspaceAccess")).inheritLocalMoveAccess(base, authorizedDoc)
  }
  tracePersistedLocalChange(base.id, created, authorizedDoc, changeBytes)
  return authorizedDoc
}

async function persistNativeLocalSnapshot(base: Automerge.Doc<WorkspaceDocumentV2>, edited: Automerge.Doc<WorkspaceDocumentV2>,
  input: LocalSnapshotCommit, transaction: WorkspaceTransactionContext, beforeWrite?: () => Promise<void>) {
  if (typeof window === "undefined") {
    const { prepareLocalSnapshot } = await import("./sync/workspaceLocalCommit")
    const basis = await transaction.getVerifiedReceivedHistoryBaseline()
    const { admission, evidence } = await prepareLocalSnapshot(base, edited, input, transaction,
      basis, await transaction.loadCausalEvidence())
    const reused = canReuseAdmittedDocument(admission, Automerge.getHeads(edited))
    const doc = reused ? edited : Automerge.load<WorkspaceDocumentV2>(admission.authorizedDocument)
    try {
      const { receiveWorkspaceEngineBootstrap } = await import("./sync/workspaceEngineJournal")
      const checkpoint = input.migrationFrontier && !basis && typeof indexedDB !== "undefined" &&
        admission.pendingHashes.length === 0 && admission.quarantinedHashes.length === 0
        ? await receiveWorkspaceEngineBootstrap(doc, admission.authorizedDocument, input.profile, admission.verifiedAuthorizations)
        : undefined
      await transaction.commitWorkspace(doc, admission.authorizedDocument, admission.verifiedAuthorizations,
        input.command, evidence, undefined, undefined, (beforeWrite || checkpoint) && (async () => {
          if ((await localWorkspaceAdmissionAuthority(doc, input.profile)).credentialFingerprint !== admission.credentialFingerprint) {
            throw new Error("Workspace authority changed during validation. Retry synchronization.")
          }
          await beforeWrite?.()
        }), checkpoint)
    }
    catch (error) { if (!reused) Automerge.free(doc); throw error }
    return doc
  }
  throw new Error("Local workspace snapshot commits require a worker")
}

function tracePersistedLocalChange(workspaceId: string, created: CreatedLocalChange,
  doc: Automerge.Doc<WorkspaceDocumentV2>, changeBytes: Uint8Array): void {
  meshTrace("document.persisted", { workspaceId, recordId: created.receipt.changeHash, changeId: created.receipt.changeHash,
    phase: "local", component: "automerge", heads: Automerge.getHeads(doc), bytes: changeBytes.byteLength })
}

function ensureContentWrite(role: WorkspaceRole): void {
  if (role === "visitor") assertWorkspaceCapability(role, "content.write")
}
