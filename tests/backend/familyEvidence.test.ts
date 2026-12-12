// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { documentJournal } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';

const scratch: string[] = [];
function tmp() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'family-evidence-'));
  scratch.push(folder);
  return folder;
}
afterAll(() => {
  for (const folder of scratch) fs.rmSync(folder, { recursive: true, force: true });
});

const evidenceModule = () => import('../../src/backend/familyEvidence');
const datesModule = () => import('../../src/backend/documentDates');
const february = Date.UTC(2026, 1, 4);
const january = Date.UTC(2026, 0, 4);
const quote = { page: 2, quote: 'Dated 2/1/2026' };

function doc(name: string, fields: Partial<DocRecord> = {}): DocRecord {
  return { docId: name, hash: name, name, folder: 'Room', rel: name, size: 20, ...fields };
}

const deal = (...records: DocRecord[]) => ({
  docs: new Map(records.map((record) => [record.docId, record])), lastOrder: january,
});
const mdy = { order: 'mdy', lastCompactYear: 2027 } as const;
const view = { sight: new Map(), closed: new Set<string>() };
const strong = [doc('31012024.pdf'), doc('01312024.pdf')] as const;

function core(fields: string) {
  return {
    'docProps/core.xml': '<cp:coreProperties'
      + ' xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
      + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">'
      + fields + '</cp:coreProperties>',
  };
}

it('shut-folder document never reaches Evidence', async () => {
  const { evidenceOf } = await evidenceModule();
  const record = doc('secret.pdf', { summary: 'Confidential text' });
  expect(evidenceOf(record, { ...view, closed: new Set([record.docId]) }, mdy)).toBeNull();
});

it('every signal reaches Evidence via the compile-time exhaustive record guard', async () => {
  const { evidenceOf, evidenceFields } = await evidenceModule();
  const copies = [{
    folder: 'Room', rel: 'Elsewhere/copy.pdf', name: 'copy.pdf', times: { home: { modified: february } },
  }];
  const record = doc('Draft.docx', {
    copies, times: { office: { created: january, modified: february } }, pages: 7, tracked: 3,
    comments: 2, notes: 4, words: ['terms'], summary: 'Terms agreed', keywords: ['credit'],
    stated: { date: quote, version: { page: 1, quote: 'Draft 4' } },
    properties: core('<dc:title>Agreement &amp; Terms</dc:title><dc:creator>A. Example</dc:creator>'
      + '<cp:lastModifiedBy>B. Example</cp:lastModifiedBy><dcterms:created>2024-01-31T09:00:00Z</dcterms:created>'
      + '<dcterms:modified>2024-02-01T09:00:00Z</dcterms:modified>'),
  });
  const evidence = evidenceOf(record, view, mdy);
  for (const [field, status] of Object.entries(evidenceFields.doc)) {
    if (status === 'used' && field in record) expect(evidence, field).toHaveProperty(field, Reflect.get(record, field));
  }
  for (const fields of Object.values(evidenceFields)) {
    for (const status of Object.values(fields)) expect(status).toMatch(/^(used|excluded: .+)$/);
  }
  expect(evidence).toMatchObject({
    extension: '.docx', statedDate: '2026-02-01', metadata: {
      title: 'Agreement & Terms', author: 'A. Example', lastSavedBy: 'B. Example',
      created: '2024-01-31', modified: '2024-02-01',
    },
  });
});

it('parses 01 credit agreement > 01 12312024 > doc by path component', async () => {
  const { evidenceOf } = await evidenceModule();
  const record = doc('doc.pdf', { rel: '01 credit agreement/01 12312024/doc.pdf' });
  expect(evidenceOf(record, view, mdy)?.places[0].components).toContainEqual({
    name: '01 12312024', withoutDate: '01 ', date: '2024-12-31',
  });
});

it.each([
  ['01 12-31-2024', '2024-12-31'],
  ['12312024', '2024-12-31'],
  ['2024-12-31', '2024-12-31'],
  ['December 31, 2024', '2024-12-31'],
  ['13452024', undefined],
  ['20241231', '2024-12-31'],
  ['12311989', undefined],
])('parses %s as %s', async (name, date) => {
  const { dateIn } = await datesModule();
  expect(dateIn(name, mdy)?.date).toBe(date);
});

it('reads ambiguous 01022024 using room order while preserving unambiguous 31012024', async () => {
  const { roomDateOrder } = await evidenceModule();
  const { dateIn } = await datesModule();
  const order = roomDateOrder(deal(strong[0]));
  expect(dateIn('01022024', order)?.date).toBe('2024-02-01');
  expect(dateIn('31012024', mdy)?.date).toBe('2024-01-31');
});

it('a tie gives month first, as does missing evidence', async () => {
  const { roomDateOrder } = await evidenceModule();
  const { dateIn } = await datesModule();
  for (const snapshot of [deal(...strong), deal()]) {
    expect(dateIn('01022024', roomDateOrder(snapshot))?.date).toBe('2024-01-02');
  }
});

it.each([
  ['filename 2-1-2026', doc('2-1-2026.pdf')],
  ['stated date', doc('draft.pdf', { stated: { date: quote } })],
  ['dc:title date', doc('draft.pdf', { properties: core('<dc:title>Agreement 2/1/2026</dc:title>') })],
  ['PDF Info date', doc('draft.pdf', { properties: { Subject: 'Agreement 2/1/2026' } })],
])('%s uses created-time corroboration to break a written tie', async (_source, record) => {
  const { roomDateOrder } = await evidenceModule();
  expect(roomDateOrder(deal(...strong, { ...record, times: { office: { created: february } } })).order).toBe('mdy');
  expect(roomDateOrder(deal(...strong, { ...record, times: { office: { created: january } } })).order).toBe('dmy');
});

it('deduplicates written dates and timestamp support across sources, copies and PCs', async () => {
  const { roomDateOrder } = await evidenceModule();
  const repeated = doc('31012024.pdf', {
    stated: { date: { page: 1, quote: '31/1/2024' } },
    properties: { Title: 'Agreement 31-01-2024' },
  });
  expect(roomDateOrder(deal(repeated, strong[1])).order).toBe('mdy');
  const ambiguous = doc('2-1-2026.pdf', {
    stated: { date: quote }, times: { office: { created: january }, home: { modified: january } },
    copies: [{
      folder: 'Room', rel: 'Copies/2-1-2026.pdf', name: '2-1-2026.pdf', times: { home: { created: january } },
    }],
  });
  const opposite = doc('2-1-2026 other.pdf', { times: { office: { modified: february } } });
  expect(roomDateOrder(deal(...strong, ambiguous, opposite)).order).toBe('mdy');
});

it('uses modified time at the matching place and discards conflicting PC observations', async () => {
  const { roomDateOrder } = await evidenceModule();
  const record = doc('draft.pdf', {
    times: { office: { modified: february } },
    copies: [{ folder: 'Room', rel: '2-1-2026/draft.pdf', name: 'draft.pdf', times: { home: { modified: january } } }],
  });
  expect(roomDateOrder(deal(...strong, record)).order).toBe('dmy');
  const conflict = doc('2-1-2026.pdf', { times: { home: { modified: january }, office: { created: february } } });
  expect(roomDateOrder(deal(...strong, conflict)).order).toBe('mdy');
  expect(roomDateOrder(deal(strong[0], { ...conflict, times: { office: { created: february } } })).order).toBe('dmy');
});

it('ISO dcterms:created supplies ordering evidence and casts no written vote', async () => {
  const { evidenceOf, roomDateOrder } = await evidenceModule();
  const record = doc('draft.docx', {
    properties: core('<dcterms:created>2026-01-31T09:00:00Z</dcterms:created>'),
    times: { office: { created: january } },
  });
  expect(evidenceOf(record, view, mdy)?.metadata.created).toBe('2026-01-31');
  expect(roomDateOrder(deal(...strong, record)).order).toBe('mdy');
  const iso = doc('2026-01-31.pdf', { times: { office: { created: january } } });
  expect(roomDateOrder(deal(...strong, iso)).order).toBe('mdy');
});

it("one deal's order never changes another's", async () => {
  const { roomDateOrder } = await evidenceModule();
  const first = deal(strong[0]);
  expect(roomDateOrder(first).order).toBe('dmy');
  expect(roomDateOrder(deal()).order).toBe('mdy');
  expect(roomDateOrder(first).order).toBe('dmy');
});

it('uses identical shared replay on two PCs and keeps each first sighting in replay order', async () => {
  const { evidenceOf, roomDateOrder } = await evidenceModule();
  const shared = nodeFolder(tmp());
  const office = documentJournal({
    shared, local: nodeFolder(tmp()), installId: 'office', clock: () => '2026-10-02T00:00:00Z',
  });
  const home = documentJournal({
    shared, local: nodeFolder(tmp()), installId: 'home', clock: () => '2026-10-01T00:00:00Z',
  });
  office.append('deal', { ...strong[0] });
  const initial = office.read('deal');
  expect(roomDateOrder(initial).order).toBe('dmy');
  home.append('deal', { ...strong[0] });
  office.append('deal', { ...strong[1] });
  for (const reader of [office, home]) {
    const journal = reader.read('deal');
    expect(roomDateOrder(journal).order).toBe('mdy');
    const record = journal.docs.get(strong[0].docId)!;
    expect(evidenceOf(record, { ...journal, closed: view.closed }, mdy)?.firstSeen).toEqual([
      ['office', '2026-10-02T00:00:00Z'], ['home', '2026-10-01T00:00:00Z'],
    ]);
  }
});

it('uses the replay year for compact dates and nominations on both PCs', async () => {
  const { evidenceOf, roomDateOrder } = await evidenceModule();
  const { proposeGroups } = await import('../../src/backend/familyGroups');
  const record = doc('Agreement 12312028.pdf', {
    docId: 'a', rel: '12312028/Agreement 12312028.pdf',
    stated: { date: { page: 1, quote: '12312028' } }, properties: { ModDate: '12312028' },
  });
  const other = doc('Agreement.docx', { docId: 'b' });
  const snapshot = { ...deal(record, other), lastOrder: Date.UTC(2027, 5, 1) };
  vi.useFakeTimers();
  try {
    for (const year of [2026, 2027]) {
      vi.setSystemTime(Date.UTC(year, 5, 1));
      const order = roomDateOrder({ ...snapshot });
      const evidence = evidenceOf(record, view, order)!;
      expect(evidence.places[0].components.map(({ date }) => date)).toEqual([
        undefined, '2028-12-31', '2028-12-31',
      ]);
      expect(evidence.statedDate).toBe('2028-12-31');
      expect(evidence.metadata.modified).toBe('2028-12-31');
      expect(proposeGroups([evidence, evidenceOf(other, view, order)!]).pairs).toEqual([['a', 'b']]);

      const earlier = roomDateOrder({ ...snapshot, lastOrder: Date.UTC(2026, 5, 1) });
      const outside = evidenceOf(record, view, earlier)!;
      expect(outside.statedDate).toBeUndefined();
      expect(proposeGroups([outside, evidenceOf(other, view, earlier)!]).pairs).toEqual([]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it('orders two revisions saved on the same day by their time of day', async () => {
  const { evidenceOf } = await evidenceModule();
  const { strongOrders } = await import('../../src/backend/familyOrder');
  const saved = (name: string, time: string) => evidenceOf(doc(name, {
    properties: core(`<dcterms:modified>2026-10-20T${time}Z</dcterms:modified>`),
  }), view, mdy)!;
  const morning = saved('a.docx', '09:00:00');
  const afternoon = saved('b.docx', '16:00:00');
  expect(strongOrders(morning, afternoon)).toEqual([-1]);
  expect(strongOrders(afternoon, morning)).toEqual([1]);
  // A value with no time of day orders by date only, so mixed precision never orders within one day.
  const dateOnly = evidenceOf(doc('c.docx', {
    properties: core('<dcterms:modified>2026-10-20</dcterms:modified>'),
  }), view, mdy)!;
  expect(strongOrders(morning, dateOnly)).toEqual([]);
});

it('reads a PDF modification date with its zone as a moment and ignores one without a zone', async () => {
  const { orderingMoment } = await evidenceModule();
  expect(orderingMoment("D:20261020090000-05'00'")).toBe('2026-10-20T14:00:00.000Z');
  expect(orderingMoment('D:20261020090000Z')).toBe('2026-10-20T09:00:00.000Z');
  expect(orderingMoment('D:20261020090000')).toBeUndefined();
  expect(orderingMoment('2026-10-20T09:00:00')).toBeUndefined();
});
