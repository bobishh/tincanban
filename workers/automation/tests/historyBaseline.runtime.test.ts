import { test } from 'vitest';
import assert from 'node:assert/strict';
import { assertWorkerHistoryCoversHeads } from '../src/historyBaseline.ts';

test('Given a signed owner checkpoint, when Worker history switches, then refuse any uncovered local head', async () => {
  const known = 'a'.repeat(64), other = 'b'.repeat(64);
  const basis = { envelope: () => ({ payload: { sourceHeads: [known] } }) } as Parameters<typeof assertWorkerHistoryCoversHeads>[0];
  await assertWorkerHistoryCoversHeads(basis, [known], () => {});
  await assert.rejects(() => assertWorkerHistoryCoversHeads(basis, [known, other], () => {}), /does not cover this Worker branch/);
});
