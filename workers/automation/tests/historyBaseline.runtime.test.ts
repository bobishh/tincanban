import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fetchWorkspaceHistoryBaselineEvidence } from '@meta-uber/mesh-workspace';
import { encodeBlindBytes } from '@meta-uber/mesh-replication/rusty-replica';

test('Given a history reference exceeding the local evidence bound, when the Worker reads it, then reject before downloading archive objects', async () => {
  const signed = encodeBlindBytes(new TextEncoder().encode(JSON.stringify({ payload: { workspaceId: 'board' } })));
  const document = 'A'.repeat(Math.ceil(16 * 1024 * 1024 * 4 / 3));
  let downloads = 0;
  await assert.rejects(() => fetchWorkspaceHistoryBaselineEvidence({ signed, document, objects: {} },
    async () => { downloads++; return undefined; }, async () => {}, 16 * 1024 * 1024 - 16), /budget|bound/i);
  assert.equal(downloads, 0);
});
