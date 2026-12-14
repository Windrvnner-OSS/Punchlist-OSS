// @vitest-environment node
// #2150: a round that ended wrote a `finding` line and its open finding for item c1; the continuing round then wrote
// a later `ok` line for c1. The item row never reads an unqualified "satisfied" beside that open finding.
import { expect, it } from 'vitest';
import { itemStanding, initialState } from '../../src/app/state';
import { docsHash, findingIdFor } from '../../src/backend/rounds';
import { setup, doc, val, deal, finding, Mem, itemsIn, OK } from './reviewKit';

const D1 = doc(1, 'Credit Agreement.pdf');
const AT = '2026-11-12T09:00:00.000Z';
const item = { id: 'c1', text: 'The margin is as agreed' };

async function rowsAfterTwoRounds() {
  const shared = new Mem();
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [D1] },
    { shared, installId: 'office', checklist: () => ({ broad: [item], product: [], sector: [] }) });
  await deal(s.repo);
  const docs = docsHash([D1.docId]);
  const plan = (id: string, by: string) => ({
    id, kind: 'first', by, docs, docList: [D1.docId], block: 1, sample: { percent: 10, least: 5 },
    pieces: [{ key: `item:${item.id}`, text: item.text, reason: 'new', stage: 'check' }],
  });
  let n = 0;
  const say = (pc: string, line: object) => shared.append(`checks-${pc}-d1.jsonl`,
    `${JSON.stringify({ v: 1, at: AT, pc, n: ++n, ...line })}\n`);
  const F = findingIdFor('d1', docs, item.id);
  say('laptop', { opening: { id: 'r_A', kind: 'first', by: 'laptop' } });
  say('laptop', { plan: plan('r_A', 'laptop') });
  say('laptop', { item: item.id, text: item.text, result: 'finding', finding: F, round: 'r_A' });
  say('office', { opening: { id: 'r_B', kind: 'first', by: 'office' } });
  say('office', { plan: plan('r_B', 'office') });
  say('laptop', { abandoned: { round: 'r_A', to: 'r_B' } });
  say('office', {
    item: item.id, text: item.text, result: 'ok', round: 'r_B', where: [{ docId: D1.docId, loc: 'p. 1' }],
  });
  say('office', { done: { round: 'r_B', items: [item.id], docs: [D1.docId] } });
  await finding(s.repo, F, 'Margin differs', { itemId: item.id, status: 'open' });
  const row = val(await s.ai.checklist('d1')).find((r) => r.id === item.id)!;
  return { row, F };
}

it('the backend row for an item whose ended round left an open finding is not an unqualified satisfied', async () => {
  const { row, F } = await rowsAfterTwoRounds();
  expect(row.result === 'satisfied' && !row.findingId, `row ${JSON.stringify(row)} beside open ${F}`).toBe(false);
});

it('the app\'s effective standing for that row shows the open finding, not satisfied', async () => {
  const { row, F } = await rowsAfterTwoRounds();
  const open = { id: F, dealId: 'd1', status: 'open', itemId: item.id, title: 'Margin differs', body: [], sources: [] };
  const state = { ...initialState(), dealLoad: { d1: 'loaded' as const }, findings: { [F]: open as any } };
  expect(itemStanding(state, 'd1', row).kind).toBe('finding');
});
