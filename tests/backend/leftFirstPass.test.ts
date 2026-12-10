// @vitest-environment node
import { plantChecks } from './checkFixtures';
// A first pass whose PCs have all gone, on a deal that has gained documents since, is taken over and finished like
// any other left round, and the new documents are followed by a first pass in the same call.
// Starting it afresh asked the model again about every item it had settled and could raise a second finding
// for an item whose first one had not synced yet. At deal scale: 2,000 checklist items and 300 documents.
import { describe, it, expect, vi } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { view, docsHash, findingIdFor } from '../../src/backend/rounds';
import {
  setup, doc, val, deal, finding, Mem, itemsIn, OK, checkLines, type Call, nth, affectsShown,
} from './reviewKit';
import { dealList } from './dealList';
import { paths } from './fixtures/relecloudRoom';

type Item = { id: string; text: string };
type Finding = { id: string; itemId?: string; status: string };
const GHOST = 'r_00000000000000000000000000_ghost';
const AT = '2026-11-01T09:00:00.000Z';
const byLine = (a: { n?: number }, b: { n?: number }) => (a.n ?? 0) - (b.n ?? 0);
const roundsIn = (shared: Mem) => view(checkLines(shared).sort(byLine)).rounds;
const allOk = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const listOf = (items: Item[]) => () => ({ broad: items, product: [], sector: [] });

/** a data-room document from the Relecloud room, with a few of its path's words to be found by */
function roomDoc(path: string, i: number) {
  const words = path.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3).slice(0, 6);
  return doc(i + 1, path.split('/').pop()!, { rel: path, words });
}

/** a PC that has gone left the deal's first first pass open over `docList`, with `settled` written, and left */
function leftFirst(shared: Mem, items: Item[], docList: string[], settled: object[]) {
  const docs = docsHash(docList);
  const pieces = items.map((it) => ({ key: `item:${it.id}`, text: it.text, reason: 'new', stage: 'check' }));
  const plan = { id: GHOST, kind: 'first', by: 'ghost', label: 'Old laptop', docs, docList, block: 20, pieces };
  const ghost = { v: 1, at: AT, pc: 'ghost' };
  const lines: object[] = [
    { ...ghost, n: 9000, plan },
    { ...ghost, n: 9001, member: { round: GHOST, pc: 'ghost', epoch: 1, ok: true } },
  ];
  for (const [i, line] of settled.entries()) {
    lines.push({ ...ghost, n: 9002 + i, run: docs, round: GHOST, docs: [docList[0]], ...line });
  }
  lines.push({ ...ghost, n: 9002 + lines.length, left: { round: GHOST, pc: 'ghost' } });
  plantChecks(shared, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

/** the decommissioning item raises a finding; every other item is settled */
function bondFinding(c: Call) {
  const finding = {
    result: 'finding', title: 'No decommissioning bond', workstream: 'Legal',
    body: ['None is posted. [^1]'], next: 'Ask.', sources: [{ doc: nth(c, 1), page: 1 }],
  };
  return {
    items: itemsIn(c).map((it) => {
      if (!it.text.includes('decommissioning')) return { id: it.tag, ...OK(c) };
      return c.model === 'fast' ? { id: it.tag, result: 'more', need: 'the bond' } : { id: it.tag, ...finding };
    }),
  };
}

describe('a first pass whose PCs have all gone, with documents added since', () => {
  it('is finished, not started afresh: nothing it settled is asked again, and the new documents follow', async () => {
    const items = dealList().items.slice(0, 2000).map((t, i) => ({ id: `c${i + 1}`, text: t }));
    const room = paths.slice(0, 300).map(roomDoc);
    const shared = new Mem();
    const recs = { d1: room.slice(0, 280) };
    // the first ten items, wherever the parts of the question show them, each with the first new document
    const firstTen = new Set(Array.from({ length: 10 }, (_, i) => `c${i + 1}`));
    const affects = (c: Call) => {
      const shown = affectsShown(c);
      return { affected: shown.items.filter((id) => firstTen.has(id)).map((id) => `${id} ${shown.docs[0]}`) };
    };
    const s = setup(allOk, recs, { shared, installId: 'pc', checklist: listOf(items), affects, timing: { watch: 20 } });
    await deal(s.repo);
    // the PC that left had settled half the items
    const settled = items.slice(0, 1000);
    const where = [{ docId: recs.d1[0].docId, loc: 'p. 1' }];
    const lines = settled.map((it) => ({ item: it.id, text: it.text, result: 'ok', where }));
    leftFirst(shared, items, recs.d1.map((r) => r.docId), lines);
    recs.d1 = room;                                                              // 20 documents have arrived since
    const result = val(await s.ai.firstPass('d1'));
    // the left pass is taken over and finished
    const rounds = roundsIn(shared);
    expect(rounds.get(GHOST)?.end?.kind).toBe('done');
    expect(rounds.get(GHOST)?.members.has('pc')).toBe(true);
    // and the same call follows the new documents, so nothing waits on the watcher, which a close would lose
    const after = [...rounds.values()].filter((r) => r.def.id !== GHOST);
    expect(after.map((r) => [r.def.kind, r.def.docList.length, r.end?.kind])).toEqual([['first', 300, 'done']]);
    expect(result.gaps).toEqual([]);
    // each unsettled item goes to the standard model once; of the settled, the fast model looks again only at what
    // the new documents may affect (the first ten), and those passes are the sample pool: a pool of ten is 10 percent
    // rounded up to the least of 5 (as shipped), so the standard model re-settles five of them, and nothing else
    // it settled
    const textsIn = (c: Call) => itemsIn(c).map((it) => it.text);
    const asked = (model: string) => s.calls.filter((c) => c.model === model).flatMap(textsIn);
    const was = new Set(settled.map((it) => it.text));
    const touched = new Set(items.filter((it) => firstTen.has(it.id)).map((it) => it.text));
    const sampled = asked('standard').filter((t) => was.has(t));
    expect(sampled.length).toBe(5);
    expect(sampled.every((t) => touched.has(t))).toBe(true);
    expect(new Set(asked('standard')).size).toBe(asked('standard').length);
    expect(asked('standard').length).toBe(items.length - settled.length + sampled.length);
    expect(asked('fast').length).toBeLessThanOrEqual(10);
    // one question, in parts that show every settled item, each once
    const shownItems = s.affectCalls.flatMap((c) => affectsShown(c).items);
    expect(new Set(shownItems).size).toBe(shownItems.length);
    expect([...shownItems].sort()).toEqual(items.map((it) => it.id).sort());
    // and the watcher starts nothing more
    await s.ai.settled();
    expect(roundsIn(shared).size).toBe(2);
  }, 120_000);

  it('raises no second finding for an item whose finding has not synced yet (its check line has)', async () => {
    const items = [
      { id: 'c1', text: 'The margin is as in the term sheet' },
      { id: 'c2', text: 'A decommissioning bond is in place' },
      { id: 'c3', text: 'The PPA term runs past maturity' },
    ];
    const shared = new Mem();
    const d1 = doc(1, 'Credit Agreement.pdf');
    const d2 = doc(2, 'Term Sheet.pdf');
    const recs = { d1: [d1] };
    const s = setup(bondFinding, recs, { shared, installId: 'pc', checklist: listOf(items) });
    await deal(s.repo);
    const old = findingIdFor('d1', docsHash([d1.docId]), 'c2');
    leftFirst(shared, items, [d1.docId], [
      { item: 'c1', text: items[0].text, result: 'ok', where: [{ docId: d1.docId, loc: 'p. 1' }] },
      { item: 'c2', text: items[1].text, result: 'finding', finding: old },
    ]);
    recs.d1 = [d1, d2];                                                          // a document has arrived since
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    // the left PC's finding arrives through the sync client
    await finding(s.repo, old, 'No decommissioning bond', { itemId: 'c2' });
    const all = val(await s.repo.list('finding', 'd1')).map((l) => l.envelope.data as Finding);
    const open = all.filter((f) => f.itemId === 'c2' && f.status === 'open');
    expect(open.map((f) => f.id)).toEqual([old]);
  }, 30_000);

  it('does not check an item into a second finding when the document its unsynced finding cites has gone', async () => {
    const items = [{ id: 'c2', text: 'A decommissioning bond is in place' }];
    const shared = new Mem();
    const d1 = doc(1, 'Credit Agreement.pdf');
    const d2 = doc(2, 'Term Sheet.pdf');
    const recs = { d1: [d1, d2] };
    const s = setup(bondFinding, recs, { shared, installId: 'pc', checklist: listOf(items) });
    await deal(s.repo);
    const old = findingIdFor('d1', docsHash([d1.docId, d2.docId]), 'c2');
    leftFirst(shared, items, [d1.docId, d2.docId], [
      { item: 'c2', text: items[0].text, result: 'finding', finding: old, where: [{ docId: d1.docId, loc: 'p. 1' }] },
    ]);
    recs.d1 = [d2];                                                              // the cited document has gone
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    await finding(s.repo, old, 'No decommissioning bond', { itemId: 'c2' });
    const all = val(await s.repo.list('finding', 'd1')).map((l) => l.envelope.data as Finding);
    expect(all.filter((f) => f.itemId === 'c2' && f.status === 'open').map((f) => f.id)).toEqual([old]);
  }, 30_000);
});

describe('a left round the watcher takes over, started while a stoppable request runs (#2009)', () => {
  it('runs its model calls under the round\'s own stop, so the stop of that request leaves it running', async () => {
    const items = [{ id: 'c1', text: 'The margin is as in the term sheet' }];
    const shared = new Mem();
    const d1 = doc(1, 'Credit Agreement.pdf');
    const seen: unknown[] = [];
    const caller = new AbortController();
    const reply = (c: Call) => {
      const stop = currentStopSignal();
      seen.push(stop === caller.signal || stop?.aborted ? 'the request\'s stop, or ended' : 'the round\'s own');
      return allOk(c);
    };
    const recs = { d1: [] as ReturnType<typeof doc>[] };
    const s = setup(reply, recs, { shared, installId: 'pc', checklist: listOf(items), timing: { watch: 20 } });
    await deal(s.repo);
    // a pass over a deal with no documents yet only marks the deal as indexed here, which the takeover waits for
    val(await s.ai.firstPass('d1'));
    recs.d1 = [d1];
    leftFirst(shared, items, [d1.docId], []);
    caller.abort(new Error('The connection closed'));
    withStopSignal(caller.signal, () => s.ai.watchDeals());
    await vi.waitFor(() => expect(roundsIn(shared).get(GHOST)?.end?.kind).toBe('done'), { timeout: 5000 });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((stop) => stop === 'the round\'s own')).toBe(true);
  });
});
