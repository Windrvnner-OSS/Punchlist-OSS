import { expect, it } from 'vitest';
import { DocumentMeaning } from '../../src/backend/documentMeaning';
import type { DocRecord } from '../../src/backend/documents';
import type { MeaningSearch } from '../../src/backend/meaningSearch';

const unused = () => { throw new Error('not used by a recheck'); };

/** #2275: a recheck asks the meaning index once for the deal's documents, not once for each document */
it('asks the meaning index once however many documents the deal holds', async () => {
  const calls = { needs: 0, missing: 0 };
  const search = {
    adopt: async () => [],
    needs: async () => {
      calls.needs++;
      return false;
    },
    missing: async (_deal: string, docIds: readonly string[]) => {
      calls.missing++;
      return docIds.slice(0, 1);
    },
  } as unknown as MeaningSearch;
  const inventory = Array.from({ length: 2000 }, (_, n) => ({
    docId: `doc_${n}`, folder: n === 0 ? '/vdr/Open' : '/vdr/Done', rel: `f${n}.pdf`, name: `f${n}.pdf`,
  })) as unknown as DocRecord[];
  const meaning = new DocumentMeaning({
    search, attachments: '/a', inventory: () => inventory, folders: unused, print: unused, fingerprint: unused,
    list: unused,
  });
  const check = await meaning.recheck('d1', new Set(['/vdr/Open', '/vdr/Done']), true);
  expect(calls).toEqual({ needs: 0, missing: 1 });
  expect([...check.missing]).toEqual(['/vdr/Open']);
});
