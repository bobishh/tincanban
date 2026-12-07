import { workspaceEntityMap } from "../domain/entitySchemas"
import { initializeAutomerge } from "../crdt"
import { canonicalizeJson } from "../domain/identity"
import { initializePolicyBrowserRuntime } from "../iroh"
import { WasmTincanbanAdmission, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { readOfflineRustyHistory, reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { checkStoredHistoryCheckpoint, checkStoredHistoryPressure } from "./historyCheckpointVerification"
import { callHistoryWorkerHost, type HistoryArchiveJob, type HistoryArchiveRequest, type HistoryArchiveHostSign,
  type PeerHistoryProposal, type HistoryWorkerRequest, type HistoryWorkerResponse } from "./peerHistoryArchiveWorkerContract"
import { defaultStorage } from "../storage"
import { readWorkspaceBasisSnapshot } from "../storageJournal"
import { readStoredWorkspaceBytes } from "./historyCheckpointVerification"
import { createReceivedHistoryBaselineRepository, matchesPeerHistoryTransition } from "./receivedHistoryBaselineRepository"
import { verifyPeerReceivedHistoryBaseline } from "./peerHistoryBaselineReceiver"
import { readPeerHistoryRecoveryObject, retainLocalPeerHistoryArchive } from "./workspacePeerHistoryRecoveryObjects"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<HistoryWorkerRequest>) => void) | null
  postMessage(response: HistoryWorkerResponse, transfer?: Transferable[]): void
}
const encoder = new TextEncoder()

const guard = () => {}

scope.onmessage = ({ data }) => {
  scope.onmessage = null
  void processRequest(data).catch(error => scope.postMessage({ error: error instanceof Error ? error.message : String(error) }))
}

async function processRequest(request: HistoryWorkerRequest) {
  if (request.kind === "peer-history-transition") {
    const active = await createReceivedHistoryBaselineRepository(request.workspaceId, guard).readActive()
    const archiveTransitionActive = Boolean(active && matchesPeerHistoryTransition(active, request.transitionId, request.previousBaselineId))
    scope.postMessage({ result: { archiveTransitionActive } })
    return
  }
  if (request.kind === "rusty-history-disconnect") {
    await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
    const offlineRustyHistory = await readOfflineRustyHistory(request.config, guard)
    scope.postMessage({ result: { offlineRustyHistory } })
    return
  }
  if (request.kind === "stored-owner-history") {
    const { readOwnerHistorySnapshot } = await import("./receivedHistoryBaselineRepository")
    const storedOwnerHistory = await readOwnerHistorySnapshot(request.workspaceId, guard)
    scope.postMessage({ result: { storedOwnerHistory } })
    return
  }
  if (request.kind === "rusty-history-receive") {
    try {
      await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
      const { connectRustyHistoryBackupStorage } = await import("./peerHistoryBackupWorkerOperation")
      const { receiveStoredRustyHistory } = await import("./rustyHistoryReceiveWorkerOperation")
      const receivedRustyHistory = await receiveStoredRustyHistory(request, connectRustyHistoryBackupStorage(request.storage))
      scope.postMessage({ result: { receivedRustyHistory } })
    } finally { request.storage.close() }
    return
  }
  if (request.kind === "rusty-history-backup" || request.kind === "rusty-history-snapshot") {
    try {
      await initializePolicyBrowserRuntime()
      const { connectRustyHistoryBackupStorage, prepareRustyHistoryBackup, prepareRustyHistorySnapshot } =
        await import("./peerHistoryBackupWorkerOperation")
      const storage = connectRustyHistoryBackupStorage(request.storage)
      const result = request.kind === "rusty-history-backup"
        ? await prepareRustyHistoryBackup(request, storage)
        : await prepareRustyHistorySnapshot(request, storage)
      scope.postMessage({ result })
    } finally { request.storage.close() }
    return
  }
  if (request.kind !== "archive") {
    await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
    const result = request.kind === "checkpoint" ? await checkStoredHistoryCheckpoint(request) : await checkStoredHistoryPressure(request)
    scope.postMessage({ result })
    return
  }
  try {
    await archiveWorkspaceHistoryInWorker(request)
    scope.postMessage({ result: "archived" })
  } finally { request.storage.close() }
}

async function archiveWorkspaceHistoryInWorker(request: HistoryArchiveJob): Promise<void> {
  await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
  const { previousBaselineId, source, signer, storage } = request
  const { workspaceId } = source.snapshot
  const previous = previousBaselineId === null ? null : await reverifyActiveHistoryForWorkspace(workspaceId, signer.personId, guard)
  const ensureCurrent = () => callHistoryWorkerHost<void>(storage, { kind: "guard", args: [] })
  try {
    const { proposal, document, objects } = captureArchive(request, previous, nextHistoryEpoch(previous, previousBaselineId))
    const signedJson = await callHistoryWorkerHost<Uint8Array>(storage, { kind: "sign", args: [proposal] } satisfies HistoryArchiveHostSign)
    await ensureCurrent()
    await retainLocalPeerHistoryArchive(signer.personId, workspaceId, proposal.baselineId, objects, guard)
    objects.clear()
    const candidate = await verifyPeerReceivedHistoryBaseline({ signedJson, baselineDocument: document, trustedScopeAuthority: request.scope,
      previous, ensureCurrent: guard, fetch: { ensureCurrent, read: id =>
        readPeerHistoryRecoveryObject(signer.personId, workspaceId, proposal.baselineId, id, guard) } })
    try { await activateLocalArchive(request, proposal.baselineId, candidate, ensureCurrent) }
    finally { candidate.free() }
  } finally { previous?.free() }
}

function nextHistoryEpoch(previous: WasmVerifiedReceivedHistoryBaseline | null, expectedId: string | null): number {
  if (expectedId === null) return 1
  const envelope = previous?.envelope() as { payload?: { baselineId?: unknown; historyEpoch?: unknown } } | undefined
  const epoch = envelope?.payload?.historyEpoch
  if (envelope?.payload?.baselineId !== expectedId || typeof epoch !== "number" || !Number.isSafeInteger(epoch)) {
    throw new Error("Previous history basis could not be verified")
  }
  return epoch + 1
}

async function activateLocalArchive({ source, transitionId, previousBaselineId }: HistoryArchiveRequest, baselineId: string,
  candidate: WasmVerifiedReceivedHistoryBaseline, ensureCurrent: () => Promise<void>) {
  const { workspaceId, document } = source.snapshot
  const repository = createReceivedHistoryBaselineRepository(workspaceId, guard)
  await defaultStorage.withWorkspaceTransaction(workspaceId, async transaction => {
    await assertArchiveSourceCurrent(workspaceId, document, ensureCurrent)
    const active = await repository.readActive()
    if (active?.baselineId === baselineId) return
    if ((active?.baselineId ?? null) !== previousBaselineId) throw new Error("Active history changed while this archive was pending")
    const staged = await repository.readStaged()
    if (staged?.baselineId === baselineId) {
      await ensureCurrent()
      await repository.activate(staged.stageId, candidate, transaction)
      return
    }
    if (staged?.baselineId) {
      if (!matchesPeerHistoryTransition(staged, transitionId, previousBaselineId)) {
        throw new Error("A different history archive is already awaiting activation")
      }
      await repository.retainCheckpointConflictCandidate(staged.baselineId)
    }
    const snapshot = await readWorkspaceBasisSnapshot(workspaceId)
    await ensureCurrent()
    const stageId = await repository.stage(candidate, snapshot ?? null)
    await assertArchiveSourceCurrent(workspaceId, document, ensureCurrent)
    await ensureCurrent()
    await repository.activate(stageId, candidate, transaction)
  })
}

async function assertArchiveSourceCurrent(workspaceId: string, captured: Uint8Array | number[], ensureCurrent: () => Promise<void>) {
  await ensureCurrent()
  const current = await readStoredWorkspaceBytes(workspaceId)
  if (!current || current.length !== captured.length || current.some((byte, index) => byte !== captured[index])) {
    throw new Error("The board changed during history capture. Sync and retry to archive the new changes.")
  }
}

function captureArchive(request: HistoryArchiveRequest, previous: WasmVerifiedReceivedHistoryBaseline | null,
  historyEpoch: number) {
  const { source, signer, transitionId, scope: authority } = request
  const { workspaceId, genesisOwner, genesisEpoch, expectedCurrentOwner, ownershipTransfers, successionClaims,
    revocations, deviceRevocations, departures } = source.snapshot
  const control = { workspaceId, genesisOwner, genesisEpoch, expectedCurrentOwner, ownershipTransfers, successionClaims,
    revocations, deviceRevocations, departures }
  const controlJson = encoder.encode(canonicalizeJson(control))
  const authorizationJson = source.records.map(record => encoder.encode(canonicalizeJson(record)))
  const preparation = previous ? WasmTincanbanAdmission.prepareWorkspaceHistoryFromBasis(source, signer, previous) :
    WasmTincanbanAdmission.prepareWorkspaceHistory(source, signer)
  try {
    const capture = preparation.captureOriginals(historyEpoch, controlJson, authorizationJson, workspaceEntityMap)
    try {
      const rebase = capture.rebase(historyEpoch, transitionId)
      const parent = previous?.proposalParent()
      try {
        const objects = new Map<string, Uint8Array>()
        const sink = (id: string, bytes: Uint8Array) => { objects.set(id, bytes) }
        const proposal = (parent
          ? capture.writePeerHistoryProposalFromParent(rebase, authority, parent, sink, guard)
          : capture.writePeerHistoryProposal(rebase, authority, sink, guard)) as PeerHistoryProposal
        return { proposal, document: rebase.document(), objects }
      } finally { parent?.free(); rebase.free() }
    } finally { capture.free() }
  } finally { preparation.free() }
}
