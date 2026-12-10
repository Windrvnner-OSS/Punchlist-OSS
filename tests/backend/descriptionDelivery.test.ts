import { expect, it } from 'vitest';
import { describeQueue } from '../../src/backend/descriptionRound';
import { documentJournal } from '../../src/backend/documentJournal';
import { pendingReadback } from './pendingReadback';
import { doc, Mem } from './reviewKit';

it('does not fail a description attempt when its send observation is pending', async () => {
  const shared = new Mem();
  const gate = pendingReadback(shared, '"sentOk":true', 'journal.');
  const journal = documentJournal({
    shared, local: new Mem(), installId: 'office', clock: () => '2026-12-09T00:00:00Z',
  });
  const record = doc(1, 'Agreement.pdf');
  const missed: string[] = [];
  const failed: unknown[] = [];
  await describeQueue({
    records: () => [record],
    shared: () => false,
    claimedElsewhere: async () => new Map(),
    claim: async () => {},
    release: async () => {},
    send: async () => {
      journal.append('d1', { docId: record.docId, sentOk: true });
      return 'model-file';
    },
    review: async () => ({ summary: 'Agreement', keywords: [] }),
    describe: () => {},
    missed: (_, id) => { missed.push(id); },
    unreachable: () => false,
    keptFailure: (_, __, error) => { failed.push(error); },
  }, 'd1', [record.docId], () => {});
  expect(gate.names).toHaveLength(1);
  expect(missed).toEqual([]);
  expect(failed).toEqual([]);
});
