// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { ledgerName, numberDeals, type LedgerFolder } from '../../src/cli/dealLedger';
import { processTimeout } from '../host/hostLifecycleHarness';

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
}, processTimeout);

test('two runs that list the same new deals in different orders print the same number for each', () => {
  const folder = folderIn();
  let rival: ReturnType<typeof numberDeals> | undefined;
  const slow = interrupted(folder, () => { rival = numberDeals(folder, [row('b'), row('a')]); });
  const first = numbers(numberDeals(slow, [row('a'), row('b')]));
  expect(numbers(rival as ReturnType<typeof numberDeals>)).toEqual({ a: 2, b: 1 });
  expect(first).toEqual({ a: 2, b: 1 });
}, processTimeout);

test('a published change never replaces an earlier one', () => {
  const folder = folderIn();
  folder.publishExclusive('x', 'first');
  expect(() => folder.publishExclusive('x', 'second')).toThrow(/EEXIST/);
  expect(folder.read('x')).toBe('first');
  expect(folder.list().filter((name) => name.endsWith('.tmp'))).toEqual([]);
}, processTimeout);

test('a ledger file that is not a list of ids is reported, not renumbered over', () => {
  const folder = folderIn();
  folder.publishExclusive('ledger-00000001.json', '{"a":1}');
  expect(numberDeals(folder, [row('a')])).toMatchObject({
    ok: false, error: { message: expect.stringContaining('ledger-00000001.json') },
  });
}, processTimeout);

test('a ledger that cannot be read is an error that does not say it is damaged or tell anyone to remove it', () => {
  const folder = folderIn();
  numberDeals(folder, [row('a')]);
  const error = Object.assign(new Error('ledger read failed', { cause: new Error('I/O error') }), { code: 'EEXIST' });
  let reads = 0;
  const unreadable = { ...folder, read: (name: string) => {
    reads += 1;
    if (reads === 1) throw error;
    return folder.read(name);
  } };
  const result = numberDeals(unreadable, [row('a'), row('b')]);
  expect(reads).toBe(1);
  expect(folder.list()).toEqual(['ledger-00000001.json']);
  expect(result).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'deal numbers could not be read: ledger read failed: I/O error' },
  });
  expect(JSON.stringify(result)).not.toMatch(/damaged|remove/);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
test.each([
  { thrown: 'ledger storage unavailable', message: 'ledger storage unavailable' },
  { thrown: null, message: 'null' },
  {
    thrown: new Error('write failed', { cause: new Error('disk refused\nexact detail') }),
    message: 'write failed: disk refused\nexact detail',
  },
])('a publication failure ($message) is reported and not retried', ({ thrown, message }) => {
  const folder = folderIn();
  numberDeals(folder, [row('a')]);
  let publishes = 0;
  const blocked: LedgerFolder = { ...folder, publishExclusive: (name, text) => {
    publishes += 1;
    if (publishes === 1) throw thrown;
    folder.publishExclusive(name, text);
  } };
  const result = numberDeals(blocked, [row('a'), row('b')]);
  expect(publishes).toBe(1);
  expect(folder.list()).toEqual(['ledger-00000001.json']);
  expect(folder.read('ledger-00000001.json')).toBe('["a"]');
  expect(result).toMatchObject({
    ok: false, error: { kind: 'failed', message: `deal numbers could not be saved: ${message}` },
  });
}, processTimeout);

test('a folder holding 300,000 ledger files still finds the newest one', () => {
  const names = Array.from({ length: 300_000 }, (_, index) => ledgerName(index + 1));
  const published: string[] = [];
  const folder: LedgerFolder = {
    list: () => names,
    read: (name) => (name === names.at(-1) ? '["a"]' : null),
    publishExclusive: (name) => published.push(name),
  };
  expect(numbers(numberDeals(folder, [row('a'), row('b')]))).toEqual({ a: 1, b: 2 });
  expect(published).toEqual(['ledger-00300001.json']);
});

test('numbering 2000 deals does not scan the ledger for each deal', () => {
  const folder = folderIn();
  const listed = Array.from({ length: 2000 }, (_, index) => row(`ledger-deal-${index}`));
  numberDeals(folder, listed);
  let scans = 0;
  const originalIncludes = Array.prototype.includes;
  const originalIndexOf = Array.prototype.indexOf;
  const includes = vi.spyOn(Array.prototype, 'includes').mockImplementation(function (this: unknown[], id, from) {
    if (this[0] === 'ledger-deal-0') scans++;
    return originalIncludes.call(this, id, from);
  });
  const indexOf = vi.spyOn(Array.prototype, 'indexOf').mockImplementation(function (this: unknown[], id, from) {
    if (this[0] === 'ledger-deal-0') scans++;
    return originalIndexOf.call(this, id, from);
  });
  let numbered: ReturnType<typeof numberDeals>;
  try {
    numbered = numberDeals(folder, listed);
  } finally {
    includes.mockRestore();
    indexOf.mockRestore();
  }
  expect(numbered.ok && numbered.value.at(-1)?.number).toBe(2000);
  expect(scans).toBe(0);
});
