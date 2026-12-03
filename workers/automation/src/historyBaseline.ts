import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from '../../../src/vendor/browser-policy/tincanban_browser_policy.js';
import { decodeBlindBytes, encodeBlindBytes } from '@meta-uber/mesh-replication/rusty-replica';
import { legacyHistoryReader, parseStorageHistorySnapshot, parseWorkspaceHistorySnapshot, resolveOwnerHistorySnapshot, verifyOwnerHistorySnapshot,
  type BlindReplicaConfig, type HistoryBaselineFetchPort, type OwnerHistorySnapshot, type WireHistoryBaseline } from '../../../src/product-replica';

type LegacyWorkerHistoryBasis = { version: 1; wire: WireHistoryBaseline; document: string;
  encryptedObjects: Array<{ ciphertextId: string; object: unknown }> };
export type StoredWorkerHistoryBasis = { wire: OwnerHistorySnapshot } | LegacyWorkerHistoryBasis;

/** A baseline cannot install its own trust anchor. */
export function validateWorkerHistoryAuthority(snapshot: unknown, workspaceId: string, owner?: { personId: string; publicKey: string }): unknown {
  if (!snapshot) throw new Error('Worker history requires an admitted signed scope authority');
  const captured = structuredClone(snapshot);
  const authority = WasmStateCore.validateScopeAuthority(captured, Date.now()) as { scopeId: string; controller: { personId: string; publicKey: string } };
  if (authority.scopeId !== workspaceId || owner && (authority.controller.personId !== owner.personId || authority.controller.publicKey !== owner.publicKey)) {
    throw new Error('Worker history scope authority differs from admitted Owner');
  }
  return captured;
}

export async function receiveWorkerHistoryBasis(input: { wire: unknown; workspaceId: string;
  trustedScopeAuthority: unknown; previous?: WasmVerifiedReceivedHistoryBaseline;
  guard: () => void | Promise<void>; ensureCurrent: () => void; config?: BlindReplicaConfig; fetch?: HistoryBaselineFetchPort; historyArchive?: unknown
}): Promise<{ stored: StoredWorkerHistoryBasis; basis: WasmVerifiedReceivedHistoryBaseline }> {
  const wire = parseStorageHistorySnapshot(input.wire);
  await input.guard();
  if ("basis" in wire) {
    if (!input.config || input.config.workspaceId !== input.workspaceId || !input.fetch) throw new Error('Legacy history requires its pinned storage connection');
    const basis = await legacyHistoryReader(wire, input.config).receive({ ...input, fetch: input.fetch });
    try {
      await input.guard();
      const encryptedObjects = [...basis.encryptedObjects()].map(([ciphertextId, object]) => ({ ciphertextId, object }));
      const stored: LegacyWorkerHistoryBasis = { version: 1, wire, document: encodeBlindBytes(basis.document()), encryptedObjects };
      return { stored, basis };
    } catch (error) { basis.free(); throw error; }
  }
  const resolved = await resolveOwnerHistorySnapshot(wire, input.historyArchive, input.config, input.fetch, input.ensureCurrent);
  const basis = verifyOwnerHistorySnapshot(resolved, input.workspaceId, input.trustedScopeAuthority, input.previous, input.ensureCurrent);
  try { await input.guard(); return { stored: { wire: resolved }, basis }; }
  catch (error) { basis.free(); throw error; }
}

export async function restoreWorkerHistoryBasis(stored: StoredWorkerHistoryBasis, workspaceId: string,
  trustedScopeAuthority: unknown, guard: () => void | Promise<void>, ensureCurrent: () => void,
  config?: BlindReplicaConfig): Promise<WasmVerifiedReceivedHistoryBaseline> {
  if ("version" in stored) {
    if (!config || config.workspaceId !== workspaceId || stored.version !== 1 || typeof stored.document !== "string" ||
        !Array.isArray(stored.encryptedObjects) || !stored.encryptedObjects.length || stored.encryptedObjects.length > 8192) {
      throw new Error('Invalid saved legacy Worker checkpoint');
    }
    const wire = parseWorkspaceHistorySnapshot(stored.wire);
    if (!("basis" in wire)) throw new Error('Invalid saved legacy Worker checkpoint');
    await guard();
    const basis = await legacyHistoryReader(wire, config).restore({ ...stored, document: decodeBlindBytes(stored.document),
      trustedScopeAuthority, ensureCurrent });
    try { await guard(); return basis; } catch (error) { basis.free(); throw error; }
  }
  const result = await receiveWorkerHistoryBasis({ wire: stored.wire, workspaceId, trustedScopeAuthority, guard, ensureCurrent });
  return result.basis;
}

/** Never replace a Worker branch the owner has not included in the checkpoint. */
export async function assertWorkerHistoryCoversHeads(basis: WasmVerifiedReceivedHistoryBaseline, heads: readonly string[],
  guard: () => void | Promise<void>): Promise<void> {
  await guard();
  const { sourceHeads } = basis.envelope().payload as { sourceHeads: string[] };
  if (heads.length > 256 || heads.some(head => !sourceHeads.includes(head))) {
    throw new Error('The board checkpoint does not cover this Worker branch');
  }
}
