// @vitest-environment node
// A large data room arriving in many batches costs one lookup and one first check, not one for each batch (#1739).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editRecord, readRecord, recordDecline } from '../../src/app/autoRun';
import { watchAutoRun } from '../../src/app/autoRunTick';
import { freshen, FOLDER_CHECK } from '../../src/app/folderWatch';
import { RecordIndexingProgress } from '../../src/app/commands/deals';
import { ok } from '../../src/domain/result';
import type { ChecklistRow, DocumentService } from '../../src/ports';
import { owingDeal } from './autoRunKit';

type Freshen = NonNullable<DocumentService['freshen']>;
const DOCUMENTS = 2000;
const ITEMS = 41;
const BATCHES = 25;
const POLL_WAIT = FOLDER_CHECK.poll;

beforeEach(() => { FOLDER_CHECK.poll = 5; });
afterEach(() => { FOLDER_CHECK.poll = POLL_WAIT; });

const room = () => Array.from({ length: DOCUMENTS }, (_, at) => (
  { docId: `doc_${at}`, name: `File ${at}.pdf`, folder: '' }));
const checklist = () => Array.from({ length: ITEMS }, (_, at) => (
  { id: `i_${at}`, text: `Item ${at}` }) as unknown as ChecklistRow);

describe('a data room that arrives in batches', () => {
  it('waits for the room to go quiet, then looks up and checks once', async () => {
    const d = await owingDeal({ list: room, rows: checklist }, 'quiet');
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false }));
    // a host start pays a deal that is not declined (autoRunRestart.test.ts); this room is about the batches after it
    recordDecline(d.store, d.dealId);
    const stop = watchAutoRun(d.store);
    const found: Freshen = async () => ok('running' as const);
    d.store.services.docs = { ...d.store.services.docs, freshen: found };
    for (let batch = 0; batch < BATCHES; batch++) {
      const behind = d.store.get().deals[d.dealId].folders.map((folder) => ({ ...folder, indexed: batch }));
      await d.store.dispatch(RecordIndexingProgress, { dealId: d.dealId, folders: behind, log: [], done: true },
        { quiet: true });
      await freshen(d.store, d.dealId);
      expect(readRecord(d.store, d.dealId).owed, `after batch ${batch + 1}`).toBe('quiet');
    }
    expect(d.calls, 'nothing is paid while batches keep arriving').toEqual([]);
    d.store.services.docs = { ...d.store.services.docs, freshen: async () => ok('same' as const) };
    await freshen(d.store, d.dealId);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']), { timeout: 10_000 });
    expect(readRecord(d.store, d.dealId).owed).toBe(false);
    stop();
  });
});
