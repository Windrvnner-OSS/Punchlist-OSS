// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { selectEvidence } from '../../src/backend/evidenceSelection';
import { keepLines, pc, pdf, val } from './docsKit';
import { roomAtScale } from './presenceRoom';

it('keeps explicit sources beyond the room size and filters only unseen candidates', async () => {
  const { root, room, records } = roomAtScale(['Agreement.pdf', 'Amendment.pdf']);
  const [agreement, amendment, candidate] = records;
  keepLines(root, [{ ...agreement, pc: 'home' }, ...records.slice(1)]);
  const { docs } = pc(root, 'home');
  fs.unlinkSync(path.join(room, amendment.name));
  const result = selectEvidence(docs, 'd1', {
    explicit: [agreement.docId, amendment.docId, 'unknown'],
    candidates: [candidate.docId],
  }, 1);
  expect(result.records.map(({ docId }) => docId)).toEqual([agreement.docId, amendment.docId]);
  expect(result.unresolved).toEqual([{ docId: 'unknown', name: 'unknown', kind: 'unknown' }]);
  expect(result.filtered).toBe(1);
  const presence = await docs.confirmPresent('d1', result.records.map(({ docId }) => docId));
  expect(presence.missing).toEqual([expect.objectContaining({ docId: amendment.docId })]);
}, processTimeout);

it('distinguishes a recorded departure from an unseen document', () => {
  const { root, room, records } = roomAtScale();
  const [departed, unseen] = records;
  fs.unlinkSync(path.join(room, departed.name));
  keepLines(root, [...records, { ...departed, pc: 'home' }, {
    v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: departed.docId,
    left: { folder: room, rel: departed.rel },
  }]);
  const result = selectEvidence(pc(root, 'home').docs, 'd1', {
    explicit: [departed.docId, unseen.docId], candidates: [],
  }, 0);
  expect(result.records.map(({ docId }) => docId)).toEqual([unseen.docId]);
  expect(result.unresolved).toEqual([{ docId: departed.docId, name: departed.name, kind: 'departed' }]);
}, processTimeout);

it('distinguishes an unreadable source from a document in a removed folder', () => {
  const { root, room, records } = roomAtScale();
  const [unreadable, removed] = records;
  keepLines(root, [
    { ...unreadable, pages: undefined, words: undefined, readError: 'Conversion failed' },
    { ...removed, folder: path.join(root, 'old') },
    ...records.slice(2),
  ]);
  const { docs } = pc(root, 'office', undefined, { foldersNow: () => [room] });
  const result = selectEvidence(docs, 'd1', {
    explicit: [unreadable.docId, removed.docId], candidates: [],
  }, 2);
  expect(result.records).toEqual([]);
  expect(result.unresolved).toEqual([
    { docId: unreadable.docId, name: unreadable.name, kind: 'unreadable', reason: 'Conversion failed' },
    { docId: removed.docId, name: removed.name, kind: 'departed' },
  ]);
}, processTimeout);

it('keeps a shared attachment that this PC can read without a local sighting', async () => {
  const { root, office } = roomAtScale();
  const { docId } = val(await office.docs.attach('d1', { name: 'Addendum.pdf', bytes: pdf('Addendum') }));
  const { docs } = pc(root, 'home');
  const result = selectEvidence(docs, 'd1', { explicit: [docId], candidates: [] }, 0);
  expect(result.records.map((record) => record.docId)).toEqual([docId]);
  expect(await docs.confirmPresent('d1', [docId])).toEqual({ present: [docId], missing: [] });
}, processTimeout);

it('keeps an unknown model input in the presence check instead of skipping its ID', async () => {
  const { office } = roomAtScale();
  const [source] = await office.docs.wanted('d1', ['unknown'], 'model');
  expect(source?.docId).toBe('unknown');
  expect(await source.confirm?.([source.docId])).toMatchObject({
    present: [], missing: [{ docId: 'unknown', reason: expect.stringContaining('unknown') }],
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
