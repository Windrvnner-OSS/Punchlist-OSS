// @vitest-environment node
import { expect, it } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import { withEvidenceDocs } from './evidenceDocsKit';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { quotedPlace } from './ownReadsKit';

const cases = ['attachment', 'optional', 'cited', 'cited-cut', 'empty'] as const;

function expectPlacement(shared: Mem, kind: typeof cases[number], itemId: string, survivorId: string, reason: string) {
  const line = checkLines(shared).filter(({ item }) => item === itemId).at(-1);
  if (kind !== 'optional') {
    expect(line?.result).toBe('unsettled');
    expect(line?.where).toBeUndefined();
  } else {
    expect(line).toMatchObject({ result: 'ok', docs: [survivorId], where: [{ docId: survivorId }] });
    expect(line?.where).toHaveLength(1);
  }
  expect((line?.why ?? '').split(reason)).toHaveLength(2);
}

function departingRoom(records: ReturnType<typeof doc>[], departingId: string, lost: () => boolean, reason: string) {
  return withEvidenceDocs({
    records: () => records,
    attachedRoom: () => 'Attachments',
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ name, docId }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      const missing = lost() && ids.includes(departingId) ? [{ docId: departingId, reason }] : [];
      return { present: ids.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
    },
  });
}

it.each(cases)('settles Standard according to in-flight %s dependency', async (kind) => {
  const survivor = doc(1, 'Agreement.pdf');
  const departing = doc(2, 'Amendment.pdf', { folder: kind === 'attachment' ? ATTACHED : 'vdr' });
  const records = kind === 'empty' ? [departing] : [survivor, departing];
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const peers = kind === 'cited-cut' ? [
    { id: 'signatures', text: 'Confirm the agreement signatures' },
    { id: 'date', text: 'Confirm the agreement date' },
  ] : [];
  const asks: string[][] = [];
  const shared = new Mem();
  const reason = 'Amendment.pdf: The pages could not be read.';
  let lost = false;
  const docs = departingRoom(records, departing.docId, () => lost, reason);
  const usual = agentReads({ d1: records });
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    expect(call.model).toBe('standard');
    if (!lost) expect(sentNames(call)).toEqual(records.map(({ name }) => name));
    asks.push(rows.map(({ tag }) => tag));
    if (kind === 'empty') {
      lost = true;
      return { items: rows.map(({ tag }) => ({ id: tag, result: 'more', need: 'Signed agreement' })) };
    }
    const results = rows.map(({ tag }, index) => {
      const where = [quotedPlace(survivor.docId)];
      if (index === 0 && !lost && kind.startsWith('cited')) where.push(quotedPlace(departing.docId));
      return { id: tag, result: 'ok', where };
    });
    lost = true;
    if (kind === 'cited-cut' && asks.length === 1) return JSON.stringify({ items: results }).slice(0, -4);
    return { items: results };
  }, { d1: records }, {
    agent: (call) => {
      const reply = usual(call);
      return kind === 'attachment' && call.prompt.includes('This is turn 1 of')
        ? { tool: 'read', docs: ['vdr/Agreement.pdf', 'Attachments/Amendment.pdf'] } : reply;
    },
    docs, shared, width: 2, installId: 'pc',
    checklist: () => ({ broad: [item, ...peers], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.agentCalls.length).toBeGreaterThan(0);
    expect(asks).toEqual(kind === 'cited-cut' ? [
      [item.id, ...peers.map(({ id }) => id)], [peers[1].id],
    ] : [[item.id]]);
    expectPlacement(shared, kind, item.id, survivor.docId, reason);
    for (const { id } of peers) {
      expect(checkLines(shared).filter(({ item }) => item === id).at(-1)?.result).toBe('ok');
    }
  } finally {
    await check.ai.close();
  }
});
