// @vitest-environment node
// Recheck chosen checklist items: only those items are judged again, by the same path a deep check takes, and the
// rest of the checklist and the deal's last full-check date stay as they were.
import { expectOk } from '../expectOk';
import { it, expect } from 'vitest';
import {
  setup, doc, val, deal, Mem, itemsIn, OK, agentReads, finding, question, checkLines, type Call,
} from './reviewKit';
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

async function configuredDeal() {
  const s = setup((c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] }, {
    flags, agent: agentReads({ d1: [FA] }, flags), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  await deal(s.repo);
  return s;
}

async function checkedDeal() {
  const s = await configuredDeal();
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
}, 10_000);

it('refuses an id the deal does not have, and an empty list', async () => {
  const s = await configuredDeal();
  const unknown = await s.ai.checkAll({ dealId: 'd1', items: ['nope'] });
  expect(unknown.ok).toBe(false);
  expect(JSON.stringify(unknown)).toContain('nope');
  const empty = await s.ai.checkAll({ dealId: 'd1', items: [] });
  expect(empty.ok).toBe(false);
});

it('rechecking an item whose finding is open checks that finding, and no other', async () => {
  const find = (it: { text: string }) => (/point (3|9) about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: `Point differs: ${it.text}`, workstream: 'Legal',
      body: ['It differs. [^1]'],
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
});

it('a recheck of one item changes no unselected finding, even one on a reworded item', async () => {
  const find = (it: { text: string }) => (/point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [^1]'],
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
});

it('rechecks an item whose finding is closed', async () => {
  const find = (it: { text: string }) => (/point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [^1]'],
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
  expectOk(result);
});

it('a recheck that raises a finding hears responses about that finding only', async () => {
  let raising = false;
  const find = (it: { text: string }) => (raising && /point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [^1]'],
      sources: [{ doc: 'doc_000000000000000000000001', page: 1 }] }
    : { id: it.tag, ...OK(c) })) });
  const s = setup(reply, { d1: [FA] }, {
    flags: find, agent: agentReads({ d1: [FA] }, find), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items.slice(0, 5), product: [], sector: [] }),
    hears: () => ({ affected: ['f_other q_12'] }), verify: () => ({ stands: false }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await finding(s.repo, 'f_other', 'Unrelated finding', { sources: [] });
  await question(s.repo, 'q_12', 12, 'Which ratio was agreed?', 'It is 1.25x.', { respondedBy: 'Counsel' });
  const three = val(await s.ai.checklist('d1')).find((r) => r.text.includes('point 3 about'))!;
  const before = await stored(s.repo, 'f_other');
  raising = true;
  val(await s.ai.checkAll({ dealId: 'd1', items: [three.id] }));
  await s.ai.settled();
  expect(val(await s.ai.checklist('d1')).find((r) => r.id === three.id)!.result).toBe('finding');
  expect((await stored(s.repo, 'f_other')) === before).toBe(true);
  expect(s.affectCalls.every((c) => !c.prompt.includes('Unrelated finding'))).toBe(true);
  // the response sweep ran for the raised finding, and its ask never names the unrelated one
  expect(s.hearCalls.length).toBeGreaterThan(0);
  expect(s.hearCalls.every((c) => !c.prompt.includes('Unrelated finding'))).toBe(true);
});

it('a recheck with nothing left to check says so and writes nothing', async () => {
  const find = (it: { text: string }) => (/point 3 about/.test(it.text) ? 'finding' as const : undefined);
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => (find(it)
    ? { id: it.tag, result: 'finding', title: 'Point differs', workstream: 'Legal', body: ['It differs. [^1]'],
      sources: [{ doc: 'doc_000000000000000000000001', page: 1 }] }
    : { id: it.tag, ...OK(c) })) });
  const shared = new Mem();
  const s = setup(reply, { d1: [FA] }, {
    flags: find, agent: agentReads({ d1: [FA] }, find), shared, installId: 'pc',
    checklist: () => ({ broad: [items[2]], product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const three = val(await s.ai.checklist('d1'))[0];
  // the item's finding is deleted: a person's, so nothing is left to read for the item
  const id = three.findingId!;
  const found = val(await s.repo.get('finding', id))!;
  val(await s.repo.transaction({
    writes: [], deletes: [{ kind: 'finding', id, expectedRev: found.rev }],
    index: { dealId: 'd1', remove: [{ kind: 'finding', id }] },
  }));
  const tombstone = { kind: 'finding', dealId: 'd1', id, title: 'x', snapshot: { itemId: three.id } };
  val(await s.repo.transaction({
    writes: [{ kind: 'tombstone', id, data: tombstone, expectedRev: null }],
    index: { dealId: 'd1', add: [{ kind: 'tombstone', id }] },
  }));
  const linesBefore = checkLines(shared).length;
  const result = await s.ai.checkAll({ dealId: 'd1', items: [three.id] });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain('nothing left to check again');
  expect(checkLines(shared).length).toBe(linesBefore);
});

it('a recheck of chosen items counts the items the model gave no usable answer on as unchecked', async () => {
  let rechecking = false;
  const s = setup((c: Call) => ({
    items: itemsIn(c).filter((it) => !(rechecking && /point (7|1999) about/.test(it.text)))
      .map((it) => ({ id: it.tag, ...OK(c) })),
  }), { d1: [FA] }, {
    flags, agent: agentReads({ d1: [FA] }, flags), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const rows = val(await s.ai.checklist('d1'));
  const id = (n: number) => rows.find((r) => r.text.includes(`point ${n} about`))!.id;
  rechecking = true;
  const result = val(await s.ai.checkAll({ dealId: 'd1', items: [id(7), id(8), id(1999)] }));
  expect(result).toMatchObject({ itemsInRound: 3, findingsInRound: 0, unchecked: { items: 2, findings: 0 } });
});
