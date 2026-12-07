// @vitest-environment node
// Recheck chosen checklist items: only those items are judged again, by the same path a deep check takes, and the
// rest of the checklist and the deal's last full-check date stay as they were.
import { it, expect } from 'vitest';
import { setup, doc, val, deal, Mem, itemsIn, OK, agentReads, type Call } from './reviewKit';
import type { Repository } from '../../src/ports';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] });
const N = 2000;
const items = Array.from({ length: N }, (_, i) =>
  ({ id: `c${i + 1}`, text: `Checklist point ${i + 1} about the credit agreement` }));
/** every 20th item is a gap (100 of them); the rest are satisfied */
const isGap = (it: { text: string }) => +/point (\d+)/.exec(it.text)![1] % 20 === 0;
const flags = (it: { text: string }) => (isGap(it) ? 'gap' as const : undefined);
/** the stored finding, whole: a change to it in any field shows */
const stored = async (repo: Repository, id: string) => JSON.stringify(val(await repo.get('finding', id)));
const closeFinding = async (repo: Repository, id: string) => {
  const found = val(await repo.get('finding', id))!;
  const data = { ...(found.envelope.data as object), status: 'closed' };
  val(await repo.transaction({ writes: [{ kind: 'finding', id, data, expectedRev: found.rev }] }));
};
const numbersIn = (calls: { prompt: string }[]) =>
  new Set(calls.flatMap((c) => [...c.prompt.matchAll(/point (\d+) about/g)].map((m) => +m[1])));

async function checkedDeal() {
  const s = setup((c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] }, {
    flags, agent: agentReads({ d1: [FA] }, flags), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const rows = val(await s.ai.checklist('d1'));
  return { s, rows, id: (n: number) => rows.find((r) => r.text.includes(`point ${n} about`))!.id };
}

it('rechecking 3 chosen items of 2,000 judges only those 3 and changes nothing else', async () => {
  const { s, rows, id } = await checkedDeal();
  const stateBefore = val(await s.ai.checked('d1'));
  const chosen = [id(7), id(20), id(1999)];
  const callsBefore = s.agentCalls.length;
  const askedBefore = s.calls.length;
  const result = val(await s.ai.checkAll({ dealId: 'd1', items: chosen }));
  expect(result).toMatchObject({
    checklistItems: 2000,
    itemsInRound: 3,
    findingsInRound: 0,
    unchecked: { items: 0, findings: 0 },
  });
  // only the chosen items were read, the gap among them (point 20) searched for again on unchanged documents
  const asked = [...s.agentCalls.slice(callsBefore), ...s.calls.slice(askedBefore)];
  expect(numbersIn(asked)).toEqual(new Set([7, 20, 1999]));
  // every other item's recorded result is exactly as it was
  const after = val(await s.ai.checklist('d1'));
  const others = (list: typeof rows) => JSON.stringify(list.filter((r) => !chosen.includes(r.id)));
  expect(others(after) === others(rows)).toBe(true);
  expect(after.filter((r) => chosen.includes(r.id)).map((r) => r.result)).toEqual(['satisfied', 'gap', 'satisfied']);
  // the last full check and its offer to go deeper are as they were
  expect(val(await s.ai.checked('d1'))).toEqual(stateBefore);
}, 120_000);

it('refuses an id the deal does not have, and an empty list', async () => {
  const { s } = await checkedDeal();
  const unknown = await s.ai.checkAll({ dealId: 'd1', items: ['nope'] });
  expect(unknown.ok).toBe(false);
  expect(JSON.stringify(unknown)).toContain('nope');
  const empty = await s.ai.checkAll({ dealId: 'd1', items: [] });
  expect(empty.ok).toBe(false);
}, 120_000);

it('rechecking an item whose finding is open checks that finding, and no other', async () => {
  const find = (it: { text: string }) => (/point (3|9) about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: `Point differs: ${it.text}`, workstream: 'Legal',
      body: ['It differs. [1]'],
      sources: [{ doc: 'doc_000000000000000000000001', page: 1 }] }
    : { id: it.tag, ...OK(c) })) });
  const s = setup(reply, { d1: [FA] }, {
    flags: find, agent: agentReads({ d1: [FA] }, find), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items.slice(0, 20), product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const rows = val(await s.ai.checklist('d1'));
  const three = rows.find((r) => r.text.includes('point 3 about'))!;
  expect(three.result).toBe('finding');
  const before = s.verifyCalls.length;
  const result = val(await s.ai.checkAll({ dealId: 'd1', items: [three.id] }));
  // one piece: the item's finding, as a deep check reads it; point 9's finding is not read
  expect(result).toMatchObject({ itemsInRound: 0, findingsInRound: 1, unchecked: { items: 0, findings: 0 } });
  const asked = s.verifyCalls.slice(before).map((c) => c.prompt).join('\n');
  expect(asked).toContain('point 3 about');
  expect(asked).not.toContain('point 9 about');
}, 120_000);

it('a recheck of one item changes no unselected finding, even one on a reworded item', async () => {
  const find = (it: { text: string }) => (/point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [1]'],
      sources: [{ doc: 'doc_000000000000000000000001', page: 1 }] }
    : { id: it.tag, ...OK(c) })) });
  let list = items.slice(0, 20);
  const s = setup(reply, { d1: [FA] }, {
    flags: find, agent: agentReads({ d1: [FA] }, find), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: list, product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const rows = val(await s.ai.checklist('d1'));
  const other = rows.find((r) => r.text.includes('point 5 about'))!;
  const raised = rows.find((r) => r.text.includes('point 3 about'))!.findingId!;
  // the item with the finding is reworded in the checklist: a deal-wide check would mark that finding
  list = list.map((it) => (it.id === 'c3' ? { ...it, text: `${it.text}, as amended` } : it));
  const before = await stored(s.repo, raised);
  val(await s.ai.checkAll({ dealId: 'd1', items: [other.id] }));
  expect((await stored(s.repo, raised)) === before).toBe(true);
}, 120_000);

it('rechecks an item whose finding is closed', async () => {
  const find = (it: { text: string }) => (/point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [1]'],
      sources: [{ doc: 'doc_000000000000000000000001', page: 1 }] }
    : { id: it.tag, ...OK(c) })) });
  const s = setup(reply, { d1: [FA] }, {
    flags: find, agent: agentReads({ d1: [FA] }, find), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: [items[2]], product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const three = val(await s.ai.checklist('d1')).find((r) => r.text.includes('point 3 about'))!;
  await closeFinding(s.repo, three.findingId!);
  const result = await s.ai.checkAll({ dealId: 'd1', items: [three.id] });
  expect(result.ok).toBe(true);
}, 120_000);
