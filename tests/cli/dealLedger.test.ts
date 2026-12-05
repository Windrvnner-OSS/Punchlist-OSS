// @vitest-environment node
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { numberDeals, type LedgerFolder } from '../../src/cli/dealLedger';

const row = (id: string) => ({ id, name: id, number: 0 });
const folderIn = () => nodeFolder(mkdtempSync(path.join(tmpdir(), 'cli-ledger-')));
const numbers = (result: ReturnType<typeof numberDeals>) =>
  result.ok ? Object.fromEntries(result.value.map((deal) => [deal.id, deal.number])) : result;

/** A folder that runs `rival` once, between this run reading the ledger and publishing its change. */
function interrupted(folder: LedgerFolder, rival: () => void): LedgerFolder {
  let pending = true;
  return {
    ...folder,
    publishExclusive: (name, text) => {
      if (pending) {
        pending = false;
        rival();
      }
      folder.publishExclusive(name, text);
    },
  };
}

test('a run that loses the race to another run re-reads and keeps both runs deals, each with its own number', () => {
  const folder = folderIn();
  numberDeals(folder, [row('a')]);
  const slow = interrupted(folder, () => numberDeals(folder, [row('a'), row('b')]));
  expect(numbers(numberDeals(slow, [row('a'), row('c')]))).toEqual({ a: 1, c: 3 });
  expect(numbers(numberDeals(folder, [row('a'), row('b'), row('c')]))).toEqual({ a: 1, b: 2, c: 3 });
});

test('two runs that see the same new deal give it one number', () => {
  const folder = folderIn();
  const slow = interrupted(folder, () => numberDeals(folder, [row('a')]));
  expect(numbers(numberDeals(slow, [row('a')]))).toEqual({ a: 1 });
});

test('a published change never replaces an earlier one', () => {
  const folder = folderIn();
  folder.publishExclusive('x', 'first');
  expect(() => folder.publishExclusive('x', 'second')).toThrow(/EEXIST/);
  expect(folder.read('x')).toBe('first');
  expect(folder.list().filter((name) => name.endsWith('.tmp'))).toEqual([]);
});

test('a ledger file that is not a list of ids is reported, not renumbered over', () => {
  const folder = folderIn();
  folder.publishExclusive('ledger-00000001.json', '{"a":1}');
  expect(numberDeals(folder, [row('a')])).toMatchObject({
    ok: false, error: { message: expect.stringContaining('ledger-00000001.json') },
  });
});
