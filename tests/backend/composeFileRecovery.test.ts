// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { docIdFor } from '../../src/domain/documentId';
import { sha256 } from '../../src/domain/sha256';
import { expectOk } from '../expectOk';
import { northStandIn } from './northStandIn';

const TIERS = { fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough' };
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

describe('the backend uploads a file again when North no longer holds it (#411)', () => {
  it('an attached document North lost between two questions is sent again and the second answer is read', async () => {
    const north = await northStandIn({ answer: () => '{"text": "Read it.", "sources": []}' });
    close = north.close;
    const service = northService({
      address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS,
      sleep: async () => {}, pollMs: 1,
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-recovery-'));
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
      label: 'This PC', user: () => 'adoe', service,
    });
    try {
      const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures/ImageOnly.pdf')));
      const attached = await backend.docs.attach('d1', { name: 'Credit Agreement.pdf', bytes });
      expectOk(attached);
      const docId = docIdFor(sha256(bytes));
      const ask = () => backend.ai.answer({
        dealId: 'd1', message: 'What is the lock-up ratio?', history: [], model: 'standard',
        attachments: [{ doc: 'Credit Agreement.pdf', docId }],
      });
      expectOk(await ask());
      north.files.clear();                                   // the store took the file out
      expectOk(await ask());
      expect(north.files.size).toBe(1);                      // uploaded again, not left missing
    } finally {
      await backend.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
