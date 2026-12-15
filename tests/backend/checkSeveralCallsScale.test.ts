// @vitest-environment node
/**
 * Several tool calls a turn at the size of a real deal (8.T10): a 2,000-document room and a 2,000-item checklist in
 * check batches. Six finds in one turn put the same ledger bytes before the next request as six finds over six
 * turns, in fewer turns, and a run of limits.chatTurns replies of five calls each ends capped.
 */
import { describe, expect, it, vi } from 'vitest';
import { treeKit } from '../../src/backend/agentTreeKit';
import { checkAgent } from '../../src/backend/agentCheckLoop';
import type { DocRecord } from '../../src/backend/documents';
import { answerOf, find, kitWith, question, rec } from './agentCheckToolsKit';

const setting = vi.hoisted(() => ({ chatTurns: 25 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get chatTurns() { return setting.chatTurns; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const SIZE = 2_000;
const BATCH = 4;
const pad = (n: number) => String(n).padStart(4, '0');
const TOPICS = ['Credit Agreement', 'Lease', 'Fee Letter', 'Permit', 'Hedging Letter', 'Insurance Policy', 'Board Minutes',
  'Tax Opinion', 'Grid Connection', 'Offtake Contract'];
const KINDS = ['amendment', 'schedule', 'certificate', 'side letter', 'consent', 'notice', 'report', 'undertaking'];
/** a subject with its own wording and a number no other has: the name of its document and what an item asks of it */
const subjectOf = (n: number) => `${TOPICS[n % TOPICS.length]} ${KINDS[(n * 7) % KINDS.length]} ${pad(n)}`;
const ASKS = ['{} is in place', 'Confirm that the {} has been signed', 'Is the {} up to date?',
  'Provide the {} and any related correspondence', 'The {} has no open conditions'];
const ROOM: DocRecord[] = Array.from({ length: SIZE }, (_v, i) => (
  rec(i + 1, `Section ${i % 40}/${subjectOf(i)}.pdf`, `Summary of the ${subjectOf(i).toLowerCase()}`)));
const itemId = (n: number) => `i_${String(n).padStart(24, '0')}`;
const CHECKLIST = Array.from({ length: SIZE }, (_v, i) => ({
  id: itemId(i), text: ASKS[i % ASKS.length].replace('{}', subjectOf(i)),
}));

/** a kit over the 2,000-document room: a find is answered by the documents whose name holds the query */
const roomKit = (say: Parameters<typeof kitWith>[0]) => kitWith(say, {
  records: () => ROOM,
  tree: () => treeKit({
    dealId: 'd1', records: ROOM, shut: new Map(), clean: new Map(), where: (r) => r.rel,
    rank: (not, q) => ROOM.filter((r) => !not.has(r.docId) && r.rel.toLowerCase().includes(q.toLowerCase())),
  }),
});

const batchItems = (batch: number) => CHECKLIST.slice(batch * BATCH, (batch + 1) * BATCH);
const batchQuestion = (batch: number) => {
  const items = batchItems(batch);
  const message = `Items:\n${items.map((item) => `${item.id}: ${item.text}`).join('\n')}`;
  return question({ message, items: items.map((item) => item.id) });
};
/** the six subjects a batch looks for: its items' own, then two documents beside them */
const subjectsOf = (batch: number) => Array.from({ length: 6 }, (_v, k) => subjectOf(batch * BATCH + k));
const gaps = (batch: number) => answerOf(...batchItems(batch).map((item) => ({
  id: item.id, result: 'gap', need: item.text,
})));

/** one batch checked, six finds each turn or one each turn; the prompts it was sent and how many turns it took */
async function checked(batch: number, perTurn: 1 | 6) {
  const queries = subjectsOf(batch).map((q) => find(q));
  const say = (n: number) => {
    if (perTurn === 6) return n === 1 ? { tool: queries } : gaps(batch);
    return n <= 6 ? queries[n - 1] : gaps(batch);
  };
  const { kit, seen } = roomKit(say);
  const done = await checkAgent(kit, { turns: 25, width: 2, searchPage: 25 }).check(batchQuestion(batch));
  return { done, prompts: seen.prompts };
}

/** the part of a request that is its results: the turn counter taken off, the random fence ids made alike */
const ledgerOf = (prompt: string) => prompt.replace(/This is turn \d+ of at most \d+\./, '')
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'FENCE');

describe('check batches of a 2,000-document room and a 2,000-item checklist (8.T10)', () => {
  it('six finds in one turn leave the next request the ledger of the same six finds over six turns', async () => {
    const together = await checked(3, 6);
    const apart = await checked(3, 1);
    expect(ledgerOf(together.prompts[1]).length).toBe(ledgerOf(apart.prompts[6]).length);
    expect(ledgerOf(together.prompts[1])).toBe(ledgerOf(apart.prompts[6]));
    expect(together.done.trail).toEqual(apart.done.trail);
    expect(together.prompts).toHaveLength(2);
    expect(apart.prompts).toHaveLength(7);
  });

  it('the whole checklist, batch after batch, finishes in fewer turns with the same outcomes', async () => {
    let turnsTogether = 0;
    let turnsApart = 0;
    for (let batch = 0; batch < SIZE / BATCH; batch++) {
      const together = await checked(batch, 6);
      const apart = await checked(batch, 1);
      turnsTogether += together.prompts.length;
      turnsApart += apart.prompts.length;
      expect(together.done.items).toEqual(apart.done.items);
    }
    expect(turnsTogether).toBeLessThan(turnsApart);
    expect(turnsApart).toBe(SIZE / BATCH * 7);
  }, 30_000);

  it.each([5, 25])('a run of limits.chatTurns (%i) replies of five calls each ends capped', async (turns) => {
    setting.chatTurns = turns;
    const say = (n: number) => ({ tool: Array.from({ length: 5 }, (_v, k) => find(subjectOf(n * 5 + k))) });
    const { kit, seen } = roomKit(say);
    const done = await checkAgent(kit).check(batchQuestion(0));
    expect(done.outcome).toBe('capped');
    expect(seen.prompts).toHaveLength(turns);
    expect(done.trail).toHaveLength((turns - 1) * 5);
    setting.chatTurns = 25;
  });
});
