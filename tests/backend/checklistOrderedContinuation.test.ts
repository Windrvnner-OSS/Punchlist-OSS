// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as evidence from '../../src/backend/checklistEvidence';
import * as dispatch from '../../src/backend/checklistDispatch';
import { tooLong } from '../../src/backend/limits';
import { withEvidenceDocs } from './evidenceDocsKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { readOwnGroup, type Seen } from '../../src/backend/ownReads';
import { items } from './arrivalEvidenceKit';
import { nineSources, quotedPlace } from './ownReadsKit';

it('keeps the read and its verdict when completeness is disabled', async () => {
  const [item] = items;
  const docs = nineSources.slice(0, 2);
  const chosen = new Map([[item.id, docs]]);
  const credit = new Set([docs[1].docId]);
  const readFor = new Map<string, Set<string>>();
  const reply: Seen = { kind: 'none', need: 'The signed schedule' };
  const seen = await readOwnGroup({ items: [item], docs }, chosen, readFor, async () => {
    readFor.set(item.id, credit);
    return new Map([[item.id, reply]]);
  }, false);
  expect(seen.get(item.id)).toEqual(reply);
  expect(readFor.get(item.id)).toEqual(credit);
});

it('continues chosen splits without a pre-ask hold', async () => {
  const records = ['Agreement.pdf', 'Schedule.pdf', 'Permit.pdf'].map((name, index) => doc(index, name));
  const [a, c, b] = records;
  const item = { id: 'terms', text: 'Confirm the terms' };
  const reason = 'Schedule.pdf left the deal.';
  const attemptedUnits: string[][] = [];
  const shared = new Mem();
  let placed = false;
  const docs = orderedRoom(records, (id) => placed && id === c.docId ? reason : undefined);
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    const names = sentNames(call);
    attemptedUnits.push(names);
    if (names.length > 1) throw tooLong('These files do not fit together.', 400);
    const rec = names[0] === a.name ? a : b;
    return { items: [{ id: item.id, result: 'ok', where: [quotedPlace(rec.docId)] }] };
  }, { d1: records }, {
    docs, shared, width: records.length, installId: 'pc',
    checklist: () => ({ broad: [item], product: [], sector: [] }),
  });
  const send = dispatch.dispatchChecklistRows;
  const live = vi.spyOn(dispatch, 'dispatchChecklistRows').mockImplementation((input) => {
    placed = true;
    return send(input);
  });
  const carried: (Seen | undefined)[] = [];
  const carrySources = evidence.carryChecklistSources;
  const carry = vi.spyOn(evidence, 'carryChecklistSources').mockImplementation((...args) => {
    carried.push(args[1]?.get(item.id));
    return carrySources(...args);
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(attemptedUnits).toEqual([[a.name, b.name], [a.name], [b.name]]);
    expect(carried[2]).toMatchObject({
      kind: 'ok', where: [{ docId: a.docId }],
    });
    expect(checkLines(shared).filter(({ item: id }) => id === item.id).at(-1)?.docs).toEqual([a.docId, b.docId]);
  } finally {
    carry.mockRestore();
    live.mockRestore();
    await check.ai.close();
  }
});

function orderedRoom(records: ReturnType<typeof doc>[], loss: (id: string) => string | undefined) {
  return withEvidenceDocs({
    records: () => records,
    attachedRoom: () => 'Attachments',
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ name, docId }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      const missing = ids.flatMap((docId) => {
        const reason = loss(docId);
        return reason ? [{ docId, reason }] : [];
      });
      return { present: ids.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
    },
  });
}
