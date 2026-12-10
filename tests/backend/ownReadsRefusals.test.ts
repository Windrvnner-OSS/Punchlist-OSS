import { expect, it } from 'vitest';
import { batchesOf } from '../../src/backend/agentBatches';
import type { ChecklistItem } from '../../src/backend/ai';
import {
  orderedUnitKey, oversizedNotices, recordRowSources, type SourceLossLedger,
} from '../../src/backend/checklistLosses';
import { readHandfulPart } from '../../src/backend/handfulParts';
import { tooLong } from '../../src/backend/limits';
import { ModelError } from '../../src/backend/modelError';
import { readChecklistHandfuls } from '../../src/backend/ownReads';
import { doc } from './reviewKit';

const candidate = doc(1, 'Candidate.pdf');
const row: ChecklistItem = { id: 'row', text: 'Is the term recorded?' };
const refusal = Object.assign(tooLong('Provider file limit: 100 pages'), { provider: 'claude', model: 'repair' });
const reason = `claude (repair): ${candidate.name}: too long to send: Provider file limit: 100 pages`;

function refuseCandidate(planned: ReadonlyMap<string, ReadonlySet<string>>, losses: SourceLossLedger = new Map()) {
  return readChecklistHandfuls([row], [candidate], {
    dealId: 'd1', model: 'standard', losses,
    room: { items: 1, docs: Infinity, stuck: 0 },
    clean: new Map(), planned, sizeOf: () => 1, isolate: async () => new Map(),
    check: async () => { throw refusal; },
    remember: () => {},
    keepRefusal: () => {},
  });
}

it('retains the provider error on an unsettled pooled row', async () => {
  const replies = await refuseCandidate(new Map([[row.id, new Set([candidate.docId])]]));
  expect(replies.get(row.id)).toMatchObject({ kind: 'weak', last: true, reason });
});

it('keeps an unplanned refusal visible to the rows that were sent the candidate', async () => {
  const losses: SourceLossLedger = new Map();
  await refuseCandidate(new Map(), losses);
  expect(oversizedNotices(losses, 'd1', row.id)).toEqual([reason]);
  expect(oversizedNotices(losses, 'd1', 'another-row')).toEqual([]);
});

it('does not pool an independent clean with ordinary units sent to other rows', async () => {
  const clean = doc(2, 'Clean.pdf');
  const comparison = doc(3, 'Blackline.pdf');
  const owner = { id: 'comparison-owner', text: 'Is the change recorded?' };
  const losses: SourceLossLedger = new Map();
  const calls: { rows: string[]; docs: string[] }[] = [];
  const run = (docs: typeof clean[]) => readChecklistHandfuls([row, owner], docs, {
    dealId: 'd1', model: 'standard', losses, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map([[comparison.docId, clean]]),
    planned: new Map([
      [row.id, new Set([clean.docId])],
      [owner.id, new Set([comparison.docId, candidate.docId])],
    ]),
    sizeOf: () => 2,
    isolate: async () => new Map(),
    remember: () => {},
    keepRefusal: () => {},
    check: async (rows, sent) => {
      calls.push({ rows: rows.map(({ id }) => id), docs: sent.map(({ name }) => name) });
      if (sent.includes(comparison)) throw refusal;
      return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
    },
  });
  await run([clean, comparison]);
  calls.length = 0;
  await run([clean, comparison, candidate]);
  expect(calls).toEqual([
    { rows: [row.id], docs: [clean.name] },
    { rows: [owner.id], docs: [candidate.name] },
  ]);
});

it.each([false, true])('routes recovery only to rows that chose it (chosen: %s)', async (chosen) => {
  const clean = doc(2, 'Clean.pdf');
  const comparison = doc(3, 'Blackline.pdf');
  const other = doc(4, 'Other.pdf');
  const neighbor = { id: 'neighbor', text: 'Is the other term recorded?' };
  const [batch] = batchesOf(
    [candidate, comparison, other].map((rec) => ({ dealId: 'd1', rec })),
    () => new Map([[comparison.docId, clean]]), 4,
  );
  const calls: { rows: string[]; docs: string[] }[] = [];
  const read = readHandfulPart(batch, { items: 2, docs: Infinity, stuck: 0 }, {
    planned: new Map([[row.id, new Set(chosen ? [clean.docId] : [candidate.docId])]]),
    required: new Map([[neighbor.id, new Set([other.docId])]]),
    refusal: (records) => records.at(-1)?.rec === comparison ? refusal : undefined,
    sent: () => {}, oversized: () => {}, failed: new Map(), completedOnStop: new Map(),
  }, async (rows, docs) => {
    calls.push({ rows: rows.map(({ id }) => id), docs: docs.map(({ name }) => name) });
    return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
  }, () => {});
  await read([row, neighbor]);
  const both = [row.id, neighbor.id];
  expect(calls).toEqual(chosen ? [
    { rows: both, docs: [candidate.name] },
    { rows: [row.id], docs: [clean.name] },
    { rows: [neighbor.id], docs: [other.name] },
  ] : [{ rows: both, docs: [candidate.name, other.name] }]);
});

it('keeps Big’s exact refusal for a pooled row when another row planned Big', async () => {
  const big = doc(2, 'Big.pdf');
  const small = doc(3, 'Small.pdf');
  const owner = { id: 'owner', text: 'Is the large source complete?' };
  const losses: SourceLossLedger = new Map();
  await readChecklistHandfuls([owner, row], [big, small], {
    dealId: 'd1', model: 'standard', losses, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map(), planned: new Map([[owner.id, new Set([big.docId])]]),
    sizeOf: () => 2, isolate: async () => new Map(),
    check: async (rows, sent) => {
      if (sent.includes(big)) throw refusal;
      return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
    },
    remember: () => {},
    keepRefusal: () => {},
  });
  const reason = 'claude (repair): Big.pdf: too long to send: Provider file limit: 100 pages';
  expect(oversizedNotices(losses, 'd1', row.id)).toEqual([reason]);
  const plannedOnly = { id: 'planned-only' };
  recordRowSources(losses, [{ dealId: 'd1', rec: big }], [plannedOnly]);
  expect(oversizedNotices(losses, 'd1', plannedOnly.id)).toEqual([reason]);
  expect(oversizedNotices(losses, 'd1', owner.id, new Set([big.docId]))).toEqual([]);
  expect(oversizedNotices(losses, 'd1', row.id, new Set([big.docId]))).toEqual([]);
});

it('reads the clean alone for a row that planned both the clean and the refused comparison', async () => {
  const clean = doc(2, 'Clean.pdf');
  const comparison = doc(3, 'Blackline.pdf');
  const losses: SourceLossLedger = new Map();
  const replies = await readChecklistHandfuls([row], [clean, comparison], {
    dealId: 'd1', model: 'standard', losses, room: { items: 1, docs: Infinity, stuck: 0 },
    clean: new Map([[comparison.docId, clean]]),
    planned: new Map([[row.id, new Set([clean.docId, comparison.docId])]]),
    sizeOf: () => 1, isolate: async () => new Map(),
    check: async (_rows, sent) => {
      if (sent.includes(comparison)) throw refusal;
      expect(sent).toEqual([clean]);
      return new Map([[row.id, { kind: 'ok', where: [] }]]);
    },
    remember: () => {},
    keepRefusal: () => {},
  });
  expect(replies.get(row.id)).toEqual({ kind: 'ok', where: [] });
});

it('tries a different clean with the same comparison after the first tuple is refused', async () => {
  const first = doc(4, 'First clean.pdf');
  const second = doc(5, 'Second clean.pdf');
  const comparison = doc(6, 'Shared blackline.pdf');
  const losses: SourceLossLedger = new Map();
  const run = (clean: typeof first) => readChecklistHandfuls([row], [clean, comparison], {
    dealId: 'd1', model: 'standard', losses, room: { items: 1, docs: Infinity, stuck: 0 },
    clean: new Map([[comparison.docId, clean]]), planned: new Map([[row.id, new Set([comparison.docId])]]),
    sizeOf: () => 1, isolate: async () => new Map(),
    check: async (_rows, sent) => {
      if (sent[0] === first) throw refusal;
      expect(sent).toEqual([second, comparison]);
      return new Map([[row.id, { kind: 'ok', where: [] }]]);
    },
    remember: () => {},
    keepRefusal: () => {},
  });
  expect((await run(first)).get(row.id)?.kind).toBe('weak');
  expect((await run(second)).get(row.id)?.kind).toBe('ok');
});

it('keeps the refused order distinct from the same documents in reverse', () => {
  const first = { dealId: 'd1', rec: doc(1, 'A.pdf') };
  const second = { dealId: 'd1', rec: doc(2, 'B.pdf') };
  const refused = new Set([orderedUnitKey([first, second])]);
  expect(refused.has(orderedUnitKey([second, first]))).toBe(false);
});

it('continues a settled row on an independently planned clean after its comparison is refused', async () => {
  const clean = doc(2, 'Clean.pdf');
  const comparison = doc(3, 'Blackline.pdf');
  const cleanOf = () => new Map([[comparison.docId, clean]]);
  const [batch] = batchesOf([candidate, comparison].map((rec) => ({ dealId: 'd1', rec })), cleanOf, 3);
  const planned = new Map([[row.id, new Set([clean.docId])]]);
  const required = new Map([[row.id, new Set([comparison.docId])]]);
  const calls: string[][] = [];
  const read = readHandfulPart(batch, { items: 1, docs: 2, stuck: 0 }, {
    planned, required, sent: () => {}, oversized: () => {}, refusal: () => undefined,
    failed: new Map(), completedOnStop: new Map(),
  }, async (_items, docs) => {
    calls.push(docs.map(({ name }) => name));
    if (docs.includes(comparison)) throw refusal;
    const { name: doc, docId } = docs[0];
    return new Map([[row.id, { kind: 'ok', where: [{ doc, docId, loc: 'p. 1' }] }]]);
  }, () => {});
  const result = await read([row]);
  expect(calls).toEqual([['Candidate.pdf'], ['Clean.pdf', 'Blackline.pdf'], ['Clean.pdf']]);
  expect(result.got.get(0)).toEqual({
    kind: 'ok', where: [
      { doc: 'Candidate.pdf', docId: candidate.docId, loc: 'p. 1' },
      { doc: 'Clean.pdf', docId: clean.docId, loc: 'p. 1' },
    ],
  });
});

it('keeps a settled row on refusal while a different row still needs the recovered clean', async () => {
  const clean = doc(2, 'Clean.pdf');
  const comparison = doc(3, 'Blackline.pdf');
  const pending = doc(4, 'Pending.pdf');
  const other = { id: 'other', text: 'Is the other term recorded?' };
  const [batch] = batchesOf(
    [candidate, pending, comparison].map((rec) => ({ dealId: 'd1', rec })),
    () => new Map([[comparison.docId, clean]]), 4,
  );
  const stopped = new ModelError('Request refused', undefined, { retryable: false });
  const completedOnStop = new Map();
  const seen = { kind: 'ok', where: [] } as const;
  const read = readHandfulPart(batch, { items: 2, docs: 1, stuck: 0 }, {
    planned: new Map([[row.id, new Set([clean.docId])]]),
    required: new Map([[row.id, new Set([pending.docId])]]),
    refusal: (records) => records.at(-1)?.rec === comparison ? refusal : undefined,
    sent: () => {}, oversized: () => {}, failed: new Map(), completedOnStop,
  }, async (rows, docs) => {
    if (docs.includes(pending)) throw stopped;
    return new Map(rows.map(({ id }) => [id, { ...seen, where: [] }]));
  }, () => {});
  await expect(read([row, other])).rejects.toBe(stopped);
  expect([...completedOnStop]).toEqual([[other, seen]]);
});
