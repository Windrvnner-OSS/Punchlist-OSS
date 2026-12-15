// @vitest-environment node
// What each way a deal's documents get indexed owes afterwards: the first index, a scan, and the folder watch (#1739).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { whenIndexed } from './indexingTestCompletion';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { editRecord, markLooking, readRecord } from '../../src/app/autoRun';
import { watchAutoRun } from '../../src/app/autoRunTick';
import { freshen, FOLDER_CHECK } from '../../src/app/folderWatch';
import { ok } from '../../src/domain/result';
import type { DocumentService } from '../../src/ports';
import { make } from './dealKit';

type Freshen = NonNullable<DocumentService['freshen']>;
const FOLDERS = [{ path: 'C:\\Deals\\Proseware\\VDR export', label: 'Data room', files: 900, size: '2.0 GB' }];
const POLL_WAIT = FOLDER_CHECK.poll;

beforeEach(() => { FOLDER_CHECK.poll = 5; });
afterEach(() => { FOLDER_CHECK.poll = POLL_WAIT; });

async function readyDeal(freshenWith?: Freshen, { settleFirstIndex = true } = {}) {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await IndexDeal.run(made.store, { dealId });
  await whenIndexed(made.store, dealId);
  // the first index owed its follow-up; these tests are about the looks after it
  if (settleFirstIndex) editRecord(made.store, dealId, (record) => ({ ...record, owed: false }));
  if (freshenWith) made.store.services.docs = { ...made.store.services.docs, freshen: freshenWith };
  return { ...made, dealId };
}

const running: Freshen = async () => ok('running' as const);
const same: Freshen = async () => ok('same' as const);

/** the deal's recorded counts fall behind what is indexed, so the next look's run has counts to write */
async function fallBehind(made: Awaited<ReturnType<typeof readyDeal>>) {
  const behind = made.store.get().deals[made.dealId].folders.map((folder) => ({ ...folder, indexed: 0 }));
  await made.store.dispatch(RecordIndexingProgress, { dealId: made.dealId, folders: behind, log: [], done: true },
    { quiet: true });
}

describe('a run that has not recorded its end', () => {
  it('is marked while it runs, so a host that stops now still owes it', async () => {
    const made = await readyDeal(running);
    const { store, dealId } = made;
    store.services.docs = { ...store.services.docs, poll: () => new Promise(() => {}) };
    void freshen(store, dealId, { byCommand: true });
    await vi.waitFor(() => expect(readRecord(store, dealId).looking).toBe('owe'));
  });

  it('a declined command that joins the started run turns the mark into a decline', async () => {
    const made = await readyDeal(running);
    const { store, dealId } = made;
    store.services.docs = { ...store.services.docs, poll: () => new Promise(() => {}) };
    void freshen(store, dealId);
    await vi.waitFor(() => expect(readRecord(store, dealId).looking).toBe('owe'));
    void freshen(store, dealId, { byCommand: true, declined: true });
    expect(readRecord(store, dealId).looking).toBe('declined');
  });

  it('a recovery look that finds the same counts still owes what the unfinished look found', async () => {
    const made = await readyDeal(running);
    const { store, dealId } = made;
    markLooking(store, dealId, false);
    store.services.docs = { ...store.services.docs, freshen: same };
    await freshen(store, dealId);
    expect(readRecord(store, dealId).owed).toBe('now');
  });

  it('a recovery look keeps the decline of the unfinished look it recovers', async () => {
    const made = await readyDeal(running);
    const { store, dealId } = made;
    markLooking(store, dealId, true);
    await freshen(store, dealId);
    expect(readRecord(store, dealId).owed).toBe(false);
    expect(readRecord(store, dealId).declinedAt).toEqual(expect.any(String));
  });

  it('is cleared when the run ends', async () => {
    const made = await readyDeal(running);
    await freshen(made.store, made.dealId, { byCommand: true });
    expect(readRecord(made.store, made.dealId).looking).toBeUndefined();
  });
});

describe('what a folder look owes', () => {
  it('a look a command made owes at once; the watch owes once it is quiet', async () => {
    const made = await readyDeal(running);
    const { store, dealId } = made;
    await freshen(store, dealId, { byCommand: true });
    expect(readRecord(store, dealId).owed).toBe('now');
    const watched = await readyDeal(running);
    await freshen(watched.store, watched.dealId);
    expect(readRecord(watched.store, watched.dealId).owed).toBe('quiet');
  });

  it('a later look that finds nothing more makes the quiet owe payable', async () => {
    const made = await readyDeal(running);
    await freshen(made.store, made.dealId);
    made.store.services.docs = { ...made.store.services.docs, freshen: same };
    await freshen(made.store, made.dealId);
    expect(readRecord(made.store, made.dealId).owed).toBe('now');
  });

  it('a replaced file with the same counts still owes, since its run started', async () => {
    const made = await readyDeal(running);
    await freshen(made.store, made.dealId);
    expect(readRecord(made.store, made.dealId).owed).not.toBe(false);
  });

  it('a look that found nothing owes nothing', async () => {
    const made = await readyDeal(same);
    await freshen(made.store, made.dealId, { byCommand: true });
    expect(readRecord(made.store, made.dealId).owed).toBe(false);
  });

  it('a declined scan owes nothing, shows as declined, and does not swallow the next change', async () => {
    const made = await readyDeal(running);
    await fallBehind(made);
    await freshen(made.store, made.dealId, { byCommand: true, declined: true });
    expect(readRecord(made.store, made.dealId)).toMatchObject({ owed: false, declinedAt: expect.any(String) });
    await freshen(made.store, made.dealId);
    expect(readRecord(made.store, made.dealId).owed).toBe('quiet');
  });

  it('a declined scan stays declined when a second command joins its look', async () => {
    const slow: Freshen = async () => { await new Promise((r) => setTimeout(r, 20)); return ok('running' as const); };
    const made = await readyDeal(slow);
    const first = freshen(made.store, made.dealId, { byCommand: true, declined: true });
    const second = freshen(made.store, made.dealId, { byCommand: true });
    await Promise.all([first, second]);
    expect(readRecord(made.store, made.dealId)).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('a declined scan of an unchanged room does not make an earlier quiet find payable', async () => {
    const made = await readyDeal(running);
    await freshen(made.store, made.dealId);
    made.store.services.docs = { ...made.store.services.docs, freshen: same };
    await freshen(made.store, made.dealId, { byCommand: true, declined: true });
    expect(readRecord(made.store, made.dealId).owed).toBe('quiet');
  });

  it('a look a check made owes like any other look: a first pass after a check finds nothing new', async () => {
    const made = await readyDeal(running);
    await freshen(made.store, made.dealId);
    expect(readRecord(made.store, made.dealId).owed).toBe('quiet');
  });

  it('a command that joins the watch\'s look makes what it found payable at once', async () => {
    const slow: Freshen = async () => { await new Promise((r) => setTimeout(r, 20)); return ok('running' as const); };
    const made = await readyDeal(slow);
    const timer = freshen(made.store, made.dealId);
    const command = freshen(made.store, made.dealId, { byCommand: true });
    await Promise.all([timer, command]);
    expect(readRecord(made.store, made.dealId).owed).toBe('now');
  });
});

describe('what the first index owes', () => {
  it('owes at once when its end is recorded', async () => {
    const made = await readyDeal(undefined, { settleFirstIndex: false });
    expect(readRecord(made.store, made.dealId).owed).toBe('now');
  });
});

describe('the first index pays once its end is saved', () => {
  it('looks up and checks as soon as the deal is ready, not at the next round', async () => {
    const calls: string[] = [];
    const made = make({
      ai: {
        keyInformation: async () => { calls.push('lookup'); return ok({ sent: 1, parties: [], details: '' }); },
        firstPass: async () => {
          calls.push('pass');
          return ok({ written: [], gaps: [], unsettled: [], marked: [] });
        },
        checklist: async () => ok([{ id: 'i_1', text: 'An item' } as never]),
      },
      docs: { list: async () => ok([{ docId: 'doc_1', name: 'a.pdf', folder: '' }]) },
    });
    await made.store.boot();
    watchAutoRun(made.store);
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS, indexHere: true });
    await vi.waitFor(() => expect(calls).toEqual(['lookup', 'pass']), { timeout: 10_000 });
  });
});
