// @vitest-environment node
import { expect, it } from 'vitest';
import { planChecklistRecords, rememberChecklistRead } from '../../src/backend/checklistEvidence';
import { items } from './arrivalEvidenceKit';
import { citedItems, nineSources, seedBaseline, type sourceItem } from './ownReadsKit';
import { checkLines, deal, itemsIn, listedIds, Mem, setup, val } from './reviewKit';

type EvidenceRows = [typeof sourceItem, typeof nineSources][];

async function runOwnRows(rows: EvidenceRows, docs: typeof nineSources, width: number) {
  const shared = new Mem();
  const chosen = new Map(rows.map(([item, sources]) => [item.id, sources]));
  const settled = rows.map(([item]) => item);
  seedBaseline(shared, settled, (item) => chosen.get(item.id)!);
  const planning: string[] = [];
  const loaded: string[] = [];
  const s = setup(citedItems, { d1: docs }, {
    shared, width, installId: 'pc', checklist: () => ({ broad: settled, product: [], sector: [] }),
    wanted: async (_dealId, ids, mode) => {
      if (mode === 'plan') planning.push(...ids);
      return ids.flatMap((id) => {
        const doc = docs.find(({ docId }) => docId === id);
        return doc ? [{ docId: id, name: doc.name, read: () => {
          loaded.push(id);
          return Buffer.from(doc.name);
        } }] : [];
      });
    },
  });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const fast = s.calls.filter((call) => call.model === 'fast' && itemsIn(call).length);
  return { fast, planning, loaded, shared };
}

it('packs overlapping narrow selections without preflight upload', async () => {
  const [first, second] = items;
  const [a, b, c] = nineSources;
  const { fast, planning, loaded } = await runOwnRows([[first, [a, b]], [second, [b, c]]], [a, b, c], 3);
  expect(fast.map((call) => itemsIn(call).map(({ tag }) => tag))).toEqual([[first.id, second.id]]);
  expect(fast.map(listedIds)).toEqual([[a.docId, b.docId, c.docId]]);
  expect(planning).toEqual([]);
  expect(loaded).toEqual([a.docId, b.docId, c.docId]);
});

it('shares identical wide chunks without preflight upload', async () => {
  const [first, second] = items;
  const [a, b, c, d, e, f, g, h, j] = nineSources.map(({ docId }) => docId);
  const rows: EvidenceRows = [
    [first, nineSources.slice(0, 6)],
    [second, [...nineSources.slice(0, 3), ...nineSources.slice(6)].reverse()],
  ];
  const { fast, planning, loaded } = await runOwnRows(rows, nineSources, 3);
  const asked = fast.map((call) => itemsIn(call).map(({ tag }) => tag));
  expect(asked).toEqual([[first.id, second.id], [first.id], [second.id]]);
  expect(fast.map(listedIds)).toEqual([[a, b, c], [d, e, f], [g, h, j]]);
  expect(planning).toEqual([]);
  expect(loaded).toEqual([a, b, c, d, e, f, g, h, j]);
});

it('credits a pooled read only to rows that chose it', async () => {
  const [first, second, third] = items;
  const [a, b] = nineSources;
  const rows: EvidenceRows = [[first, [a]], [second, [a]], [third, [b]]];
  const { shared, fast } = await runOwnRows(rows, [a, b], 3);
  expect(fast.map((call) => itemsIn(call).map(({ tag }) => tag))).toEqual([[first.id, second.id, third.id]]);
  const looks = checkLines(shared).flatMap((line) => line.looked?.items ?? []);
  expect(looks.map(({ item, docs }) => [item, docs])).toEqual([
    [first.id, [a.docId]], [second.id, [a.docId]], [third.id, [b.docId]],
  ]);
});

it('keeps an unavailable selection in its row plan but not in its credited reads', () => {
  const [first, second, third] = items;
  const [shared, independent, unavailable] = nineSources;
  const planned = new Map<string, ReadonlySet<string>>();
  const readFor = new Map<string, Set<string>>();
  planChecklistRecords(planned, first, [shared, unavailable]);
  planChecklistRecords(planned, second, [shared]);
  planChecklistRecords(planned, third, [independent]);
  rememberChecklistRead({
    items: [first, second, third], track: true, planned, readFor, earlier: new Map(), named: new Map(),
    seen: Object.assign(new Map(), { docs: [shared.docId, independent.docId] }),
  });
  expect(planned.get(first.id)).toEqual(new Set([shared.docId, unavailable.docId]));
  expect(readFor).toEqual(new Map([
    [first.id, new Set([shared.docId])],
    [second.id, new Set([shared.docId])],
    [third.id, new Set([independent.docId])],
  ]));
});
