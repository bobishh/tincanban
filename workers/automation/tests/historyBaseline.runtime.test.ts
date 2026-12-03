import { test } from 'vitest';
import assert from 'node:assert/strict';
import { assertWorkerHistoryCoversHeads, receiveWorkerHistoryBasis } from '../src/historyBaseline.ts';
import { encodeBlindBytes } from '@meta-uber/mesh-replication/rusty-replica';
import { MAX_ARCHIVE_PART_BYTES } from '@meta-uber/mesh-replication/history-archive';

test('Given a signed owner checkpoint, when Worker history switches, then refuse any uncovered local head', async () => {
  const known = 'a'.repeat(64), other = 'b'.repeat(64);
  const basis = { envelope: () => ({ payload: { sourceHeads: [known] } }) } as Parameters<typeof assertWorkerHistoryCoversHeads>[0];
  await assertWorkerHistoryCoversHeads(basis, [known], () => {});
  await assert.rejects(() => assertWorkerHistoryCoversHeads(basis, [known, other], () => {}), /does not cover this Worker branch/);
});

test('Given a history reference exceeding the local evidence bound, when the Worker reads it, then reject before downloading archive objects', async () => {
  const workspaceId = 'board', digest = 'A'.repeat(43), historyEpoch = 1;
  const signedJson = encodeBlindBytes(new TextEncoder().encode(JSON.stringify({ payload: { workspaceId, baselineId: digest, historyEpoch } })));
  const documentLength = 16 * 1024 * 1024;
  const historyArchive = { version: 1, keyEpoch: 1, entries: [{ baselineId: digest,
    baseline: { signedId: digest, documentLength, documentParts: Array(Math.ceil(documentLength / MAX_ARCHIVE_PART_BYTES)).fill(digest) },
    root: { kind: 'workspace-history-locator-root', version: 1, context: { workspaceId, historyEpoch, indexId: 'archive-locators' },
      root: { objectId: digest, ciphertextId: digest, height: 0, count: 1, first: digest, last: digest } },
  }] };
  const config = { workspaceId, origin: 'https://rusty.example', scopeId: 'scope', keyEpoch: 1, contentKey: digest,
    readToken: 'read', writeToken: 'write', servicePublicKey: digest, cursor: 0, lastUploaded: '', policyRevision: 1 };
  const ensureCurrent = () => {};
  await assert.rejects(() => receiveWorkerHistoryBasis({ wire: { kind: 'archive-reference', signedJson }, workspaceId, historyArchive,
    config, fetch: { ensureCurrent, download: async () => { throw new Error('Unexpected archive download'); } },
    trustedScopeAuthority: {}, ensureCurrent, guard: ensureCurrent }), /Owner history proof exceeds the storage snapshot limit/);
});
