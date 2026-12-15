// @vitest-environment node
// The record of follow-up work a deal owes after its documents were indexed (#1739).
import { describe, expect, it } from 'vitest';
import {
  chooseAutoRun, clearDeclined, confirmQuiet, endFirstIndex, onAutoRunOwed, oweAfterFirstIndex, oweAfterRun, owedDeals,
  readRecord,
  type AutoRunHost,
} from '../../src/app/autoRun';
import { MemoryLocal } from '../adapters/local';

function host(local = new MemoryLocal(), deals = ['d1', 'd2']) {
  const state = { deals: Object.fromEntries(deals.map((id) => [id, { id, stage: 'ready' }])) };
  const nudges: string[] = [];
  const store = { services: { local, clock: { now: () => '2026-12-14T12:00:00.000Z' } }, get: () => state } as
    unknown as AutoRunHost;
  onAutoRunOwed(store, (dealId) => nudges.push(dealId));
  return { store, local, nudges, state };
}

const run = (changed: boolean, byCommand: boolean, declined = false) => ({ changed, byCommand, declined });

describe('the owed record after a run', () => {
  it('owes nothing when the run found no change', () => {
    const { store, nudges } = host();
    oweAfterRun(store, 'd1', run(false, true));
    expect(readRecord(store, 'd1').owed).toBe(false);
    expect(nudges).toEqual([]);
  });

  it('owes at once after a command, and after the watch only once it is quiet', () => {
    const { store, nudges } = host();
    oweAfterRun(store, 'd1', run(true, true));
    oweAfterRun(store, 'd2', run(true, false));
    expect(readRecord(store, 'd1').owed).toBe('now');
    expect(readRecord(store, 'd2').owed).toBe('quiet');
    expect(nudges).toEqual(['d1', 'd2']);
  });

  it('never downgrades an owe that is payable now, and counts every write in seq', () => {
    const { store } = host();
    oweAfterRun(store, 'd1', run(true, true));
    const first = readRecord(store, 'd1').seq;
    oweAfterRun(store, 'd1', run(true, false));
    expect(readRecord(store, 'd1')).toMatchObject({ owed: 'now' });
    expect(readRecord(store, 'd1').seq).toBeGreaterThan(first);
  });

  it('confirming quiet makes a quiet owe payable, and does nothing for a deal that owes nothing', () => {
    const { store, nudges } = host();
    oweAfterRun(store, 'd1', run(true, false));
    confirmQuiet(store, 'd1');
    confirmQuiet(store, 'd2');
    expect(readRecord(store, 'd1').owed).toBe('now');
    expect(readRecord(store, 'd2').owed).toBe(false);
    expect(nudges).toEqual(['d1', 'd1']);
  });

  it('a declined run owes nothing, shows as declined, and leaves an earlier quiet owe alone', () => {
    const { store } = host();
    oweAfterRun(store, 'd1', run(true, false));
    oweAfterRun(store, 'd1', run(true, true, true));
    expect(readRecord(store, 'd1')).toMatchObject({ owed: 'quiet', declinedAt: '2026-12-14T12:00:00.000Z' });
    clearDeclined(store, 'd1');
    expect(readRecord(store, 'd1').declinedAt).toBeUndefined();
  });

  it('an unchanged declined run leaves the next change owing', () => {
    const { store } = host();
    oweAfterRun(store, 'd1', run(false, true, true));
    oweAfterRun(store, 'd1', run(true, false));
    expect(readRecord(store, 'd1').owed).toBe('quiet');
  });
});

describe('the first index', () => {
  it('owes at once, unless the person who added the deal declined', () => {
    const { store, nudges } = host();
    chooseAutoRun(store, 'd1', undefined);
    chooseAutoRun(store, 'd2', false);
    oweAfterFirstIndex(store, 'd1');
    oweAfterFirstIndex(store, 'd2');
    expect(readRecord(store, 'd1').owed).toBe('now');
    expect(readRecord(store, 'd2')).toMatchObject({ owed: false, declinedAt: expect.any(String) });
    expect(nudges).toEqual(['d1']);
  });

  it('forgets the choice once the run ended, so a later run is not declined by a left-over', () => {
    const { store } = host();
    chooseAutoRun(store, 'd1', false);
    oweAfterFirstIndex(store, 'd1');
    endFirstIndex(store, 'd1');
    oweAfterFirstIndex(store, 'd1');
    expect(readRecord(store, 'd1').owed).toBe('now');
  });

  it('decides the same way twice until the end is saved, so a repeated write cannot flip a decline', () => {
    const { store } = host();
    chooseAutoRun(store, 'd1', false);
    oweAfterFirstIndex(store, 'd1');
    oweAfterFirstIndex(store, 'd1');
    expect(readRecord(store, 'd1').owed).toBe(false);
  });

  it('treats a first index nobody chose for as on', () => {
    const { store } = host();
    oweAfterFirstIndex(store, 'd1');
    expect(readRecord(store, 'd1').owed).toBe('now');
  });

  it('lets a decline win when two starts share one run', () => {
    const { store, state } = host();
    (state.deals.d1 as { stage: string }).stage = 'indexing';
    chooseAutoRun(store, 'd1', false);
    chooseAutoRun(store, 'd1', undefined);
    oweAfterFirstIndex(store, 'd1');
    expect(readRecord(store, 'd1').owed).toBe(false);
  });
});

describe('the record on disk', () => {
  it('survives a new store on the same local data, so a restart loses nothing', () => {
    const local = new MemoryLocal();
    oweAfterRun(host(local).store, 'd1', run(true, true));
    chooseAutoRun(host(local).store, 'd2', false);
    const again = host(local).store;
    expect(owedDeals(again)).toEqual(['d1']);
    oweAfterFirstIndex(again, 'd2');
    expect(readRecord(again, 'd2').declinedAt).toBeDefined();
  });

  it('lists only deals that still exist and owe', () => {
    const local = new MemoryLocal();
    oweAfterRun(host(local).store, 'gone', run(true, true));
    oweAfterRun(host(local).store, 'd1', run(true, true));
    expect(owedDeals(host(local).store)).toEqual(['d1']);
  });
});
