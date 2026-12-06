// @vitest-environment node
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { Combined, type Line } from '../../src/backend/changeLog';
import { roomPath } from '../../src/backend/roomPath';
import { MemoryLocal } from '../adapters/local';
import { memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { deal, doc, itemsIn, Mem, nth, setup, val, type Call } from '../backend/reviewKit';

const TIMEOUT = 600_000;
function timing(issue: number, label: string, ms: number, baseline?: number) {
  console.log(`TIMING ${issue} ${label} ${ms.toFixed(2)}`);
  if (baseline !== undefined) {
    console.log(`BENCHMARK ${issue} ${label} ${ms <= baseline ? 'PASS' : 'FAIL'} (<= ${baseline} ms)`);
  }
}

const agreement = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] });
const findingReply = (c: Call) => ({
  items: itemsIn(c).map(({tag, text}) => ({
    id: tag, result: 'finding', title: `${text} differs`, workstream: 'Legal',
    body: ['The agreement differs. [1]'], sources: [{ doc: nth(c, 1), page: 2 }],
  })),
});

for (const [count, baseline] of [[250, 500], [500, 1800], [1000, 6500]]) {
  it(`458 check again with ${count} open findings`, async () => {
    const broad = Array.from({ length: count }, (_, i) => ({
      id: `c${i + 1}`, text: `Check facility agreement clause ${i + 1}`,
    }));
    const s = setup(findingReply, { d1: [agreement] }, {
      flags: () => 'finding', shared: new Mem(), installId: 'pc',
      checklist: () => ({ broad, product: [], sector: [] }),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(val(await s.repo.list('finding', 'd1'))).toHaveLength(count);
    const t = performance.now();
    const result = val(await s.ai.checkAll({ dealId: 'd1' }));
    timing(458, `check-again-${count}`, performance.now() - t, baseline);
    expect(result).toMatchObject({ findings: count, unchecked: { findings: 0 } });
  }, TIMEOUT);
}

const CHECK_COUNT = 2000;
it('461 first pass with 2,000 items and 2,000 documents', async () => {
  const topic = (i: number) => `facility${i}`;
  const broad = Array.from({ length: CHECK_COUNT }, (_, i) => ({
    id: `c${i}`, text: `Confirm the financial covenant for ${topic(i)}`,
  }));
  const room = broad.map((_, i) => doc(i + 1, `${topic(i)} covenant.pdf`, {
    words: [topic(i), 'financial', 'covenant'],
    rel: `Financing/Group ${i % 40}/${topic(i)} covenant.pdf`,
  }));
  let items: number[] = [];
  let searches = 0;
  const agent = (c: Call) => {
    const turn = Number(/This is turn (\d+) of/.exec(c.prompt)?.[1]);
    if (turn === 1) items = [...c.prompt.matchAll(/^c(\d+): /gm)].map(m => Number(m[1]));
    if (turn <= items.length) {
      searches++;
      return { tool: 'find', query: `${topic(items[turn - 1])} financial covenant` };
    }
    if (turn === items.length + 1) return { tool: 'read', docs: items.map(i => roomPath(room[i])) };
    return { items: items.map(i => ({
      id: `c${i}`, result: 'ok', where: [{ doc: room[i].docId, page: 1, quote: 'As the item requires.' }],
    })) };
  };
  const s = setup(() => ({}), { d1: room }, {
    agent, shared: new Mem(), installId: 'pc', checklist: () => ({ broad, product: [], sector: [] }),
  });
  await deal(s.repo);
  const cpu = process.cpuUsage();
  const t = performance.now();
  val(await s.ai.firstPass('d1'));
  const ms = performance.now() - t;
  timing(461, 'first-pass-wall-2000x2000', ms, 24_000);
  const used = process.cpuUsage(cpu);
  timing(461, 'first-pass-cpu-2000x2000', (used.user + used.system) / 1000);
  const rows = val(await s.ai.checklist('d1'));
  console.log(`WORKLOAD 461 searches=${searches} model-calls=${s.all.length}`);
  expect(searches).toBe(CHECK_COUNT);
  const satisfied = rows.filter(r => r.result === 'satisfied').length;
  console.log(`WORKLOAD 461 settled-rows=${rows.length} satisfied=${satisfied}`);
  expect(rows).toHaveLength(CHECK_COUNT);
}, TIMEOUT);

const pending = { status: 'pending', text: '', sources: [], forWording: 'w', opId: 'op_A' };
const found = { ...pending, status: 'found', text: 'The cap is 20%.' };
function change(pc: string, seq: number, tick: number, base: string[], data: object): Line {
  return {
    v: 1, pc, seq, at: new Date(Date.UTC(2026, 10, 10, 10, 0, 0, tick)).toISOString(), by: pc, from: pc,
    recs: [{
      kind: 'question', id: 'q1', ver: `${pc}.${seq}.0`, base,
      data: { id: 'q1', dealId: 'd1', text: 'What is the cap?', status: 'open', response: '', ...data },
    }],
  };
}

function history(count: number) {
  const original = change('A', 1, 0, [], {});
  const choices: Line[] = [];
  const bases: Line[] = [];
  let previous = 'A.1.0';
  for (let i = 1; i <= count; i++) {
    bases.push(change('B', i, i * 2, ['A.1.0'], { workstream: i % 2 ? 'Tax' : 'Legal' }));
    choices.push(change('A', i + 1, i * 2 + 1, [previous, `B.${i}.0`], { workstream: `W${i}` }));
    previous = `A.${i + 1}.0`;
  }
  return {
    original, choices, bases, tail: [
      change('C', 1, count * 2 + 2, ['A.1.0'], { draft: pending }),
      change('A', count + 2, count * 2 + 3, [previous, 'C.1.0'], { status: 'closed', draft: pending }),
      change('C', 2, count * 2 + 4, ['C.1.0'], { draft: found }),
    ],
  };
}

function read(c: Combined) {
  return c.state('question', 'q1').heads.map(h => h.data);
}

for (const [count, baseline] of [[400, 80], [1000, 1200], [3000, 11_000], [6000, 56_000]]) {
  it(`506 fresh read of ${count} choices`, () => {
    const { original, choices, bases, tail } = history(count);
    const c = new Combined();
    c.add(original);
    for (let i = 0; i < count; i++) {
      c.add(bases[i]);
      c.add(choices[i]);
    }
    for (const line of tail) c.add(line);
    const t = performance.now();
    const heads = read(c);
    timing(506, `fresh-${count}`, performance.now() - t, baseline);
    expect(heads).toMatchObject([{ status: 'closed', draft: found }]);
  }, TIMEOUT);
}

it('506 read after each of 400 late bases', () => {
  const { original, choices, bases, tail } = history(400);
  const c = new Combined();
  c.add(original);
  for (const line of [...choices, ...tail]) c.add(line, line.pc === 'A');
  let heads = read(c);
  const t = performance.now();
  for (const base of bases) {
    c.add(base);
    heads = read(c);
  }
  timing(506, 'late-bases-400', performance.now() - t, 11_000);
  expect(heads).toMatchObject([{ status: 'closed', draft: found }]);
}, TIMEOUT);

it('508 quiet create with a counterparty and no folders through 2,000 deals', async () => {
  let seq = 0;
  const clock = { now: () => new Date().toISOString() };
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo: memRepo(clock.now), ai: mockAi(opts), docs: mockDocuments(opts),
    fs: {}, sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock,
    ids: { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` },
  });
  await store.boot();
  let start = performance.now();
  let at10 = 0;
  for (let i = 1; i <= 2000; i++) {
    const t = performance.now();
    const r = await store.dispatch(CreateDeal, {
      name: `Facility ${i}`, folders: [], counterparty: `Counterparty ${i}`,
    }, { quiet: true });
    expect(r.ok).toBe(true);
    if (i === 10) timing(508, 'deal-10', at10 = performance.now() - t);
    if (i === 100) timing(508, 'deals-1-to-100', performance.now() - start);
    if (i === 200 || i === 400) {
      const now = performance.now();
      timing(508, i === 200 ? 'deals-1-to-200' : 'deals-201-to-400', now - start, i === 200 ? 42_600 : 192_700);
      start = now;
    }
    if (i === 2000) timing(508, 'deal-2000', performance.now() - t, at10);
  }
  expect(Object.keys(store.get().deals)).toHaveLength(2000);
}, TIMEOUT);
