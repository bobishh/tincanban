import * as Automerge from "@automerge/automerge/slim";
import type { BrowserWorkspaceRuntime } from "@meta-uber/mesh-workspace";
import { decodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica";
import type { LocalProfile } from "../../../src/domain/identity";
import type { WorkspaceWriteAuthorityEvidence, BlindReplicaConfig, OwnerHistorySnapshot, WorkspaceChangeAuthorization } from "../../../src/product-replica";

export function automationWorkspaceAuthority(workspaceId: string, authority: WorkspaceWriteAuthorityEvidence) {
  const { currentOwner, currentEpoch: _epoch, ...evidence } = authority;
  return { ...evidence, workspaceId, expectedCurrentOwner: currentOwner, document: [] };
}

export function automationMirrorScope(config: BlindReplicaConfig) {
  const history: Record<string, number[][]> = {};
  for (const [epoch, key] of Object.entries(config.historicalContentKeys ?? {})) {
    history[epoch] = [Array.from(decodeBlindBytes(key))];
  }
  for (const [epoch, keys] of Object.entries(config.historicalContentKeyVariants ?? {})) {
    history[epoch] = keys.map(key => Array.from(decodeBlindBytes(key)));
  }
  return { scopeId: config.scopeId, keyEpoch: config.keyEpoch, key: Array.from(decodeBlindBytes(config.contentKey)), history };
}

/** Project product commands already saved by the participant into its durable delivery journal. */
export async function queueAutomationChanges(runtime: Pick<BrowserWorkspaceRuntime<unknown>, "editableDocument" | "commitSignedChange">,
  profile: LocalProfile, bytes: Uint8Array, proofs: WorkspaceChangeAuthorization[]) {
  const current = Automerge.load(await runtime.editableDocument());
  const local = Automerge.load(bytes);
  try {
    const ownProofs = new Map(proofs.filter(proof => proof.signed.payload.deviceId === profile.device.deviceId &&
      proof.signed.payload.hashes.length === 1).map(proof => [proof.signed.payload.hashes[0]!, proof]));
    const sharedHeads = Automerge.getHeads(current).filter(head => Automerge.hasHeads(local, [head]));
    for (const change of Automerge.getChangesSince(local, sharedHeads)) {
      const { hash } = Automerge.decodeChange(change);
      if (Automerge.hasHeads(current, [hash])) continue;
      const proof = ownProofs.get(hash);
      if (!proof) throw new Error("Workspace journal is missing a signed predecessor");
      await runtime.commitSignedChange(change, proof);
    }
  } finally { Automerge.free(local); Automerge.free(current); }
}

export async function readAutomationWorkspace(
  runtime: Pick<BrowserWorkspaceRuntime<unknown>, "editableEvidence" | "verifyArchivedFrontier" | "historyLineage">, previous: Uint8Array,
  baselineId?: string): Promise<{ document: Uint8Array; proofs: unknown[]; history?: OwnerHistorySnapshot }> {
  const evidence = await runtime.editableEvidence();
  if (!evidence.historyBaselineId || evidence.historyBaselineId === baselineId) return evidence;
  const local = Automerge.load(previous), received = Automerge.load(evidence.document);
  try {
    const heads = Automerge.getHeads(local);
    if (!Automerge.hasHeads(received, heads)) await runtime.verifyArchivedFrontier(evidence.historyBaselineId, heads);
  } finally { Automerge.free(local); Automerge.free(received); }
  const baseline = (await runtime.historyLineage()).at(-1);
  if (!baseline) throw new Error("Automation archive has no verified baseline.");
  return { ...evidence, history: {
    signedJson: baseline.signed, document: baseline.document,
    proofs: Object.entries(baseline.objects).map(([objectId, bytes]) => ({ objectId, bytes })),
  } };
}
