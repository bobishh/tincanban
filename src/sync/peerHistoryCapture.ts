import { canonicalizeJson } from "../domain/identity"
import { assertSigningContextCurrent, signWithContext } from "../domain/signingContext"
import type { useTincanban } from "../state"
import { defaultStorage } from "../storage"
import { readWorkspaceBasisSnapshot, type StoredReceivedHistoryBaseline } from "../storageJournal"
import { readWorkspaceSigningAuthority } from "./changeAuthorization"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { captureProfile, encodeHistorySource, equalBytes, HistoryCaptureSourceChangedError, nativeBaselinePayload, prepareNativeCapture,
  prepareWorkspaceHistorySource } from "./historyCheckpointSource"
import { verifyPeerReceivedHistoryBaseline } from "./peerHistoryBaselineReceiver"
import { createReceivedHistoryBaselineRepository } from "./receivedHistoryBaselineRepository"
import { readPeerHistoryRecoveryObject, retainLocalPeerHistoryArchive } from "./workspacePeerHistoryRecoveryObjects"
import type { WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
type Input = { app: ReturnType<typeof useTincanban>; workspaceId: string; transitionId: string;
  previousBaselineId: string | null; guard: () => void }
type PeerProposal = { kind: string; version: number; workspaceId: string; personId: string; deviceId: string;
  baselineId: string; historyEpoch: number; transitionId: string }

export async function archiveWorkspaceHistoryLocally(input: Input): Promise<void> {
  const { app, workspaceId, transitionId, previousBaselineId, guard } = input
  const profile = captureProfile(app)
  const personId = profile.identity.personId
  const repository = createReceivedHistoryBaselineRepository(workspaceId, guard)
  const active = await repository.readActive()
  if ((active?.baselineId ?? null) !== previousBaselineId) {
    if (active && matchesTransition(active, input)) return
    throw new Error("Active history changed while this archive was pending")
  }

  const evidence = await prepareWorkspaceHistorySource(app, workspaceId, profile, transitionId, guard)
  const authority = await readWorkspaceSigningAuthority(workspaceId)
  const scope = authority.authority?.scopeAuthoritySnapshot
  guard()
  if (authority.invalid || !scope) throw new Error("Board is missing its signed authority record")
  const previous = active ? await reverifyActiveHistoryForWorkspace(workspaceId, personId, guard) : null
  try {
    if ((nativeBaselinePayload(previous)?.baselineId ?? null) !== previousBaselineId) throw new Error("Previous history basis could not be verified")
    const { candidate, signingContext } = await captureLocalArchive(input, evidence, personId, scope, previous)
    try {
      const current = async () => {
        guard()
        await assertSigningContextCurrent(signingContext)
        guard()
        if (!equalBytes(await app.readWorkspaceBytes(workspaceId), evidence.bytes)) {
          throw new HistoryCaptureSourceChangedError(String(nativeBaselinePayload(candidate)?.baselineId))
        }
      }
      await activateLocalArchive(input, candidate, current)
    } finally { candidate.free() }
  } finally { previous?.free() }
}

function matchesTransition(row: StoredReceivedHistoryBaseline, input: Input): boolean {
  if (row.scopeId !== undefined) return false
  const { payload } = JSON.parse(decoder.decode(row.signedJson)) as {
    payload?: { transitionId?: unknown; previousBaselineId?: unknown }
  }
  return payload?.transitionId === input.transitionId && payload.previousBaselineId === input.previousBaselineId
}

async function captureLocalArchive(input: Input, evidence: Awaited<ReturnType<typeof prepareWorkspaceHistorySource>>,
  personId: string, scope: unknown, previous: WasmVerifiedReceivedHistoryBaseline | null) {
  const { workspaceId, transitionId, guard } = input
  const { source, signer, resolveSigningContext } = evidence
  const { controlJson, authorizationJson } = encodeHistorySource(source)
  const { capture, rebase } = prepareNativeCapture(source, signer, previous, transitionId, controlJson, authorizationJson)
  const objects = new Map<string, Uint8Array>()
  const sink = (id: string, bytes: Uint8Array) => { objects.set(id, bytes) }
  const parent = previous?.proposalParent()
  let proposal: PeerProposal, document: Uint8Array
  try {
    proposal = (parent ? capture.writePeerHistoryProposalFromParent(rebase, scope, parent, sink, guard) :
      capture.writePeerHistoryProposal(rebase, scope, sink, guard)) as PeerProposal
    document = rebase.document()
  } finally { parent?.free(); rebase.free(); capture.free() }
  if (proposal.kind !== "workspace-history-baseline" || proposal.version !== 2 || proposal.workspaceId !== workspaceId ||
      proposal.personId !== personId || proposal.deviceId !== signer.deviceId || proposal.transitionId !== transitionId) {
    throw new Error("Local history proposal differs from its verified transition")
  }
  const signingContext = await resolveSigningContext({ workspaceId, transitionId, historyEpoch: proposal.historyEpoch })
  const signedJson = encoder.encode(canonicalizeJson(await signWithContext(signingContext, proposal)))
  guard()
  await retainLocalPeerHistoryArchive(personId, workspaceId, proposal.baselineId, objects, guard)
  objects.clear()
  const candidate = await verifyPeerReceivedHistoryBaseline({ signedJson, baselineDocument: document, trustedScopeAuthority: scope, previous,
    ensureCurrent: guard, fetch: { ensureCurrent: guard,
      read: id => readPeerHistoryRecoveryObject(personId, workspaceId, proposal.baselineId, id, guard) } })
  return { candidate, signingContext }
}

async function activateLocalArchive(input: Input, candidate: WasmVerifiedReceivedHistoryBaseline, ensureCurrent: () => Promise<void>) {
  const { workspaceId, guard } = input
  const repository = createReceivedHistoryBaselineRepository(workspaceId, guard)
  const baselineId = nativeBaselinePayload(candidate)?.baselineId
  if (typeof baselineId !== "string") throw new Error("Local history candidate is missing its baseline ID")
  await defaultStorage.withWorkspaceTransaction(workspaceId, async transaction => {
    await ensureCurrent()
    const active = await repository.readActive()
    if (active?.baselineId === baselineId) return
    if ((active?.baselineId ?? null) !== input.previousBaselineId) throw new Error("Active history changed while this archive was pending")
    const staged = await repository.readStaged()
    if (staged?.baselineId === baselineId) {
      await repository.activate(staged.stageId, candidate, transaction)
      return
    }
    if (staged?.baselineId) {
      if (!matchesTransition(staged, input)) {
        throw new Error("A different history archive is already awaiting activation")
      }
      await repository.retainCheckpointConflictCandidate(staged.baselineId)
    }
    const snapshot = await readWorkspaceBasisSnapshot(workspaceId)
    guard()
    const stageId = await repository.stage(candidate, snapshot ?? null)
    await ensureCurrent()
    await repository.activate(stageId, candidate, transaction)
  })
}
