// @vitest-environment node
// #411: a route that keeps documents in memory (no provider file store) loses one the same way a store does, when the
// store keeper rotates it out; the call is repeated after the document is read again.
import { describe, expect, it } from 'vitest';
import { inlineDocuments } from '../../src/backend/inlineDocuments';
import { withFileRecovery } from '../../src/backend/fileRecovery';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { inJobFiles } from '../../src/backend/issuedFiles';
import type { ModelService } from '../../src/backend/service';
import { Mem } from './reviewKit';

const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const doc = (n: number) => ({
  docId: id(n), name: `Doc ${n}.txt`, read: () => new TextEncoder().encode(`contents ${n}`),
  source: { from: { dealId: 'd1' }, docId: id(n) },
});

function inlineService() {
  const documents = inlineDocuments();
  const service = {
    ...documents,
    async complete(input: { files?: string[] }) {
      return documents.parts(input.files, (file) => file.data).join('|');
    },
  } as unknown as ModelService;
  return service;
}

describe('a document an in-memory route no longer holds', () => {
  it('is read again and the call repeated once', () => inJobFiles(async () => {
    const raw = inlineService();
    const keeper = new StoreKeeper(raw, new Mem(), { limit: 2, recheckMs: 0 });
    keeper.reread = async ({ docId }) => doc(Number(docId.slice(-2)));
    const svc = withFileRecovery(raw, keeper);
    const { [id(1)]: first } = await keeper.ensure([doc(1)]);
    await keeper.ensure([doc(2)]);
    await keeper.ensure([doc(3)]);                                   // the least recently used one is rotated out
    expect(await svc.complete({ model: 'fast', prompt: 'q', files: [first] })).toBe('contents 1');
  }));
});
