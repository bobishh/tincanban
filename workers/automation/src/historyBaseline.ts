import { WasmStateCore } from '../../../src/vendor/browser-policy/tincanban_browser_policy.js';
import { type OwnerHistorySnapshot } from '../../../src/product-replica';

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
