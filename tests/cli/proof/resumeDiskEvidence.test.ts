import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { nodeFolder } from '../../../src/backend/nodeFolder';
import { placesFor } from '../../../src/host/platform';
import { provePendingPublication, receiptSnapshot } from '../../host/cliProofResumeDisk';

import { journalSeed } from '../../adapters/journalFixtures';

test('a resumed receipt and pending ownership are visible to a separate reader before release', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'punchlist-resume-'));
  try {
    const local = nodeFolder(placesFor(dir).localPath);
    const barrier = path.join(dir, 'barrier');
    mkdirSync(barrier);
    local.write('ops-PC.json', '');
    const before = await receiptSnapshot(dir);
    const receipt = {
      kind: 'op' as const, schema: 1, rev: 1, updatedAt: '2026-01-01T00:00:00Z',
      data: { command: 'RequestDraft', state: 'succeeded' },
    };
    const snapshot = [{ file: 'changes-PC-deal.jsonl', text: JSON.stringify({ proof: 1, sha256: 'a'.repeat(64) }) }];
    local.write('ops-PC.json', journalSeed({ resumed: receipt }));
    local.write('pending-changes-PC.json', JSON.stringify(snapshot));
    writeFileSync(path.join(barrier, 'published'), 'pending-changes-PC.json');
    await provePendingPublication(dir, barrier, before);
    expect(await receiptSnapshot(dir)).toEqual({ resumed: receipt });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
