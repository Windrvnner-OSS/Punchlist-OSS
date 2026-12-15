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
  const check = await meaning.recheck('d1', new Set(['/vdr/Open', '/vdr/Done']), true, 1);
  expect(calls).toEqual({ needs: 0, missing: 1 });
  expect([...check.missing]).toEqual(['/vdr/Open']);
});

it('keeps the recheck token when two later scans start before adoption', async () => {
  const inventory = Array.from({ length: 200 }, (_, index) => ({
    docId: String(index), folder: '/room', rel: `${index}.pdf`,
  })) as DocRecord[];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const tokens: (number | undefined)[] = [];
  const search = {
    missing: async (_deal: string, ids: readonly string[], pass?: number) => {
      tokens.push(pass);
      await wait;
      return ids;
    },
    adopt: async (_deal: string, ids: readonly string[], pass?: number) => {
      tokens.push(pass);
      return ids;
    },
  } as unknown as MeaningSearch;
  const meaning = new DocumentMeaning({
    search, attachments: '/a', inventory: () => inventory, folders: unused, print: unused, fingerprint: unused,
    list: unused,
  });
  expect(typeof meaning.beginPass).toBe('function');
  const first = meaning.beginPass('d1');
  const recheck = meaning.recheck('d1', new Set(['/room']), true, first);
  const second = meaning.beginPass('d1');
  const third = meaning.beginPass('d1');
  release();
  expect((await recheck).missing.size).toBe(0);
  expect(new Set([first, second, third]).size).toBe(3);
  expect(tokens.length).toBeGreaterThan(1);
  expect(tokens.every((token) => token === first)).toBe(true);
});
