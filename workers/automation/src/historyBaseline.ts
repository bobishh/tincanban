import { WasmStateCore, type WasmVerifiedReceivedHistoryBaseline } from '@meta-uber/mesh-transport/wasm';
import { parseOwnerHistorySnapshot, verifyOwnerHistorySnapshot, type OwnerHistorySnapshot } from '../../../src/product-replica';

export type StoredWorkerHistoryBasis = { wire: OwnerHistorySnapshot };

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
  guard: () => void | Promise<void>; ensureCurrent: () => void }): Promise<{ stored: StoredWorkerHistoryBasis; basis: WasmVerifiedReceivedHistoryBaseline }> {
  const wire = parseOwnerHistorySnapshot(input.wire);
  await input.guard();
  const basis = verifyOwnerHistorySnapshot(wire, input.workspaceId, input.trustedScopeAuthority, input.previous, input.ensureCurrent);
  try { await input.guard(); return { stored: { wire }, basis }; }
  catch (error) { basis.free(); throw error; }
}

export async function restoreWorkerHistoryBasis(stored: StoredWorkerHistoryBasis, workspaceId: string,
  trustedScopeAuthority: unknown, guard: () => void | Promise<void>, ensureCurrent: () => void): Promise<WasmVerifiedReceivedHistoryBaseline> {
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
