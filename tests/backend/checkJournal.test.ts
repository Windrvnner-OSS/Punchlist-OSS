// @vitest-environment node
import { expect, it } from 'vitest';
import { checkJournal, orderedLines } from '../../src/backend/checkJournal';
import { parseCheckLine, roundsEndedBy } from '../../src/backend/rounds';
import { memFolder } from '../adapters/memFolder';

const ownName = 'checks-local-deal.jsonl';
const conflictName = 'checks-local-deal (1).jsonl';
const early = '2026-01-01T00:00:00.000Z';
const late = '2026-01-02T00:00:00.000Z';

function setup() {
  const shared = memFolder();
  const { readLog } = checkJournal({
    shared,
    checksName: () => ownName,
    held: new Map(),
    parseLine: parseCheckLine,
    roundsEndedBy,
  });
  return { shared, read: () => readLog('deal') };
}

function itemLine(n: number, at: string, key: string): string {
  return JSON.stringify({ v: 1, n, at, item: key }) + '\n';
}

it('journal reader orders by number, time and reader position and deduplicates conflict copies', async () => {
  const { shared, read } = setup();
  const ownTie = itemLine(2, early, 'own tie');
  shared.write(ownName, ownTie + itemLine(1, late, 'first by number') + itemLine(2, late, 'last by time'));
  shared.write(conflictName, itemLine(2, early, 'conflict tie') + ownTie);

  const keys = orderedLines(await read()).map((line) => line.item);
  expect(keys).toEqual(['first by number', 'conflict tie', 'own tie', 'last by time']);
});

it('journal reader rereads on shrink and clears ended rounds from the removed tail', async () => {
  const { shared, read } = setup();
  const kept = itemLine(1, early, 'kept');
  const done = JSON.stringify({ v: 1, n: 2, at: late, done: { round: 'ended' } });
  shared.write(ownName, kept + done);
  expect(orderedLines(await read()).map((line) => line.n)).toEqual([1]);

  shared.append(ownName, '\n');
  expect((await read()).ended).toEqual(new Set(['ended']));
  shared.write(ownName, kept);
  const reread = await read();
  expect(orderedLines(reread).map((line) => line.n)).toEqual([1]);
  expect(reread.ended.size).toBe(0);
});
