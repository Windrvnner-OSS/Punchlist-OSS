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
    // the store takes the file out after it was uploaded and before the call that names it
    let takeOut = false;
    const losing = { ...service, converse: async (...call: Parameters<NonNullable<typeof service.converse>>) => {
      if (takeOut) north.files.clear();
      takeOut = false;
      return service.converse!(...call);
    } };
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
      label: 'This PC', user: () => 'adoe', service: losing,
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
      takeOut = true;
      expectOk(await ask());
      expect(takeOut).toBe(false);                           // the call was made after the file was taken out
      expect(north.files.size).toBe(1);                      // uploaded again, not left missing
    } finally {
      await backend.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('an issues-list preview the service lost is read again from its kept file and the read goes on', async () => {
    const north = await northStandIn({ answer: (body) => {
      // the sorting call names its points P1, P2 ...; the reading call returns the list
      const sorting = /P1: /.test(JSON.stringify(body));
      return sorting ? '{"points": [{"p": 1, "title": "Lease", "workstream": "Legal", "same": ""}]}'
        : '{"points": [{"n": "1", "text": "Send the lease."}]}';
    } });
    close = north.close;
    const service = northService({
      address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS,
      sleep: async () => {}, pollMs: 1,
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-recovery-'));
    // the store takes the file out after it was uploaded and before the first question about it
    let taken = false;
    const losing = { ...service, complete: async (...call: Parameters<typeof service.complete>) => {
      if (!taken) north.files.clear();
      taken = true;
      return service.complete(...call);
    } };
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
      label: 'This PC', user: () => 'adoe', service: losing,
    });
    try {
      const bytes = new TextEncoder().encode('%PDF-1.4 1. Send the lease.');
      const doc = { docId: docIdFor(sha256(bytes)), doc: 'Issues.pdf' };
      expectOk(await backend.ai.issuesList!({ dealId: 'd1', doc, bytes, findings: [], workstreams: ['Legal'] }));
      expect(taken).toBe(true);
      expect(north.chats.length).toBeGreaterThan(0);
      expect(north.files.size).toBe(1);                      // uploaded again
      const kept = (n: string) => fs.readdirSync(path.join(os.tmpdir(), n)).includes('preview.pdf');
      // the kept file is removed
      expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('punchlist-staging-') && kept(n))).toEqual([]);
    } finally {
      await backend.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('an issues-list preview is put back into a store that already holds 500 files', async () => {
    const north = await northStandIn({ answer: (body) => {
      // the sorting call names its points P1, P2 ...; the reading call returns the list
      const sorting = /P1: /.test(JSON.stringify(body));
      return sorting ? '{"points": [{"p": 1, "title": "Lease", "workstream": "Legal", "same": ""}]}'
        : '{"points": [{"n": "1", "text": "Send the lease."}]}';
    } });
    close = north.close;
    const service = northService({
      address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS,
      sleep: async () => {}, pollMs: 1,
    });
    const fill = () => {
      for (let n = 0; n < 500; n++) {
        const id = `file_other_${n}`;
        const bytes = new TextEncoder().encode(id);
        north.files.set(id, { id, filename: `${id}.txt`, type: 'text/plain', bytes, created_at: 1, looks: 9 });
      }
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-recovery-'));
    // the store takes the file out after it was uploaded and before the first question about it
    let taken = false;
    const losing = { ...service, complete: async (...call: Parameters<typeof service.complete>) => {
      if (!taken) { north.files.clear(); fill(); }
      taken = true;
      return service.complete(...call);
    } };
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
      label: 'This PC', user: () => 'adoe', service: losing,
    });
    try {
      const bytes = new TextEncoder().encode('%PDF-1.4 1. Send the lease.');
      const doc = { docId: docIdFor(sha256(bytes)), doc: 'Issues.pdf' };
      expectOk(await backend.ai.issuesList!({ dealId: 'd1', doc, bytes, findings: [], workstreams: ['Legal'] }));
      expect(taken).toBe(true);
      expect(north.chats.length).toBeGreaterThan(0);
      expect(north.files.size).toBeGreaterThan(500);         // uploaded again beside the 500, none taken out
      const kept = (n: string) => fs.readdirSync(path.join(os.tmpdir(), n)).includes('preview.pdf');
      // the kept file is removed
      expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('punchlist-staging-') && kept(n))).toEqual([]);
    } finally {
      await backend.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
