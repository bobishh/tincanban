import { workspaceEntityMap } from "../domain/entitySchemas"
import { initializeAutomerge } from "../crdt"
import { canonicalizeJson } from "../domain/identity"
import { initializePolicyBrowserRuntime } from "../iroh"
import { WasmTincanbanAdmission, type WasmVerifiedReceivedHistoryBaseline } from "../vendor/browser-policy/tincanban_browser_policy.js"
import { reverifyActiveHistoryForWorkspace } from "./historyBaselineStartup"
import { checkStoredHistoryCheckpoint, checkStoredHistoryPressure } from "./historyCheckpointVerification"
import type { HistoryArchiveRequest, HistoryArchiveResult, HistoryWorkerRequest, HistoryWorkerResponse } from "./peerHistoryArchiveWorkerContract"

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<HistoryWorkerRequest>) => void) | null
  postMessage(response: HistoryWorkerResponse, transfer?: Transferable[]): void
}
const encoder = new TextEncoder()

// Archive construction is read-only. The caller rechecks the live session and board before activation.
const guard = () => {}

scope.onmessage = ({ data }) => {
  scope.onmessage = null
  void processRequest(data).catch(error => scope.postMessage({ error: error instanceof Error ? error.message : String(error) }))
}

async function processRequest(request: HistoryWorkerRequest) {
  if (request.kind !== "archive") {
    await Promise.all([initializeAutomerge(), initializePolicyBrowserRuntime()])
    const result = request.kind === "checkpoint" ? await checkStoredHistoryCheckpoint(request) : await checkStoredHistoryPressure(request)
    scope.postMessage({ result })
    return
  }
  const result = await buildArchive(request)
  const buffers = new Set<ArrayBuffer>()
  for (const { buffer } of [result.document, ...result.objects.values()]) {
    if (buffer instanceof ArrayBuffer) buffers.add(buffer)
  }
  scope.postMessage({ result }, [...buffers])
}

async function buildArchive(request: HistoryArchiveRequest): Promise<HistoryArchiveResult> {
  await initializePolicyBrowserRuntime()
  const { previousBaselineId, source, signer } = request
  if (previousBaselineId === null) return captureArchive(request, null, 1)
  const previous = await reverifyActiveHistoryForWorkspace(source.snapshot.workspaceId, signer.personId, guard)
  try {
    const envelope = previous?.envelope() as { payload?: { baselineId?: unknown; historyEpoch?: unknown } } | undefined
    const epoch = envelope?.payload?.historyEpoch
    if (envelope?.payload?.baselineId !== previousBaselineId || typeof epoch !== "number" || !Number.isSafeInteger(epoch)) {
      throw new Error("Previous history basis could not be verified")
    }
    return captureArchive(request, previous, epoch + 1)
  } finally { previous?.free() }
}

function captureArchive(request: HistoryArchiveRequest, previous: WasmVerifiedReceivedHistoryBaseline | null,
  historyEpoch: number): HistoryArchiveResult {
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
          : capture.writePeerHistoryProposal(rebase, authority, sink, guard)) as HistoryArchiveResult["proposal"]
        return { proposal, document: rebase.document(), objects }
      } finally { parent?.free(); rebase.free() }
    } finally { capture.free() }
  } finally { preparation.free() }
}
