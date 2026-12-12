import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { observeProofDisconnect, observeProofScanJoined } from '../cli/proof/standInStopEvery';

test('a caller joining a background look is observable before it disconnects', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'punchlist-peer-'));
  const file = path.join(root, 'peers');
  // A model call may already be held by the folder watcher before this terminal reaches the host.
  vi.stubEnv('PUNCHLIST_PROOF_PEER_LEFT', file);
  try {
    const peer = new AbortController();
    observeProofDisconnect({ name: 'LookForNewDocuments' }, peer.signal);
    observeProofScanJoined();
    expect(readFileSync(file, 'utf8')).toBe('LookForNewDocuments:joined\n');
    peer.abort();
    await new Promise<void>((done) => setImmediate(done));
    expect(readFileSync(file, 'utf8')).toBe('LookForNewDocuments:joined\nLookForNewDocuments\n');
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
