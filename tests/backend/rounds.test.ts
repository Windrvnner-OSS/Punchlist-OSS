// @vitest-environment node
// Rounds, worked out from the check log's lines alone (src/backend/rounds.ts): the state of each round, what each piece
// still needs, the sample, who owns what, fixed finding ids and codes, and liveness by this PC's own clock.
import { describe, it, expect } from 'vitest';
import {
  view,
  keptRound,
  resultGroups,
  factsOf,
  need,
  undone,
  sampled,
  counts,
  owner,
  blockOf,
  unitOf,
  findingIdFor,
  docsHash,
  Observer,
  type RLine,
  type LookedItem,
  type RoundDef,
  type Piece,
} from '../../src/backend/rounds';
import { isLatestCheck, recheckedSince } from '../../src/backend/checkOrder';
import { roundOfWork } from '../../src/backend/roundsObserver';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

let n = 0; const L = (o: Partial<RLine>, pc = 'a'): RLine => ({ at: '2026-11-12T09:00:00.000Z', n: ++n, pc, ...o });
const item = (id: string, stage: Piece['stage'] = 'check'): Piece => ({ key: `item:${id}`, text: id, reason: 'new', stage });
function lookedLine(round: string, looks: [string, boolean][], pc = 'a'): RLine {
  const items = looks.map(([item, same]): LookedItem => ({
    item, same, result: same ? 'ok' : 'finding', was: 'ok', docs: [],
  }));
  return L({ looked: { round, items } }, pc);
}

function passingLooks(round: string, pieces: Piece[], pc = 'a'): RLine {
  return lookedLine(round, pieces.map((piece) => [piece.key.slice(5), true]), pc);
}

const plan = (id: string, kind: RoundDef['kind'], pieces: Piece[], more: Partial<RoundDef> = {}): RoundDef => ({
  id, kind, by: 'a', docs: 'h', docList: [], block: 2,
  sample: { percent: 0, least: 5 }, pieces, ...more,
});

describe('the state of a round, from its lines', () => {
  it('does not follow a nonstring merge destination from a damaged log', () => {
    const invalidId: string = JSON.parse('1');
    const lines = [
      L({ plan: plan('2', 'quick', []) }),
      L({ plan: plan(invalidId, 'quick', []) }),
      L({ merged: { round: '2', into: invalidId, extra: [] } }),
    ];
    expect(keptRound(view(lines), '2')?.def.id).toBe('2');
    expect(resultGroups(lines)('2')).toBe('2');
  });

  it('ignores a merge record into a higher round id in both readers (#1457)', () => {
    const lines = [
      L({ plan: plan('a', 'quick', []) }),
      L({ plan: plan('b', 'quick', []) }),
      L({ merged: { round: 'a', into: 'b', extra: [] } }),
    ];
    expect(keptRound(view(lines), 'a')?.def.id).toBe('a');
    expect(resultGroups(lines)('a')).toBe('a');
    expect(view(lines).rounds.get('a')?.end).toBeNull();
    expect(view(lines).rounds.get('b')?.ids).toEqual(new Set(['b']));
  });

  it('ignores both records of a two-round merge loop in both readers (#1457)', () => {
    const lines = [
      L({ plan: plan('a', 'quick', []) }),
      L({ plan: plan('b', 'quick', []) }),
      L({ merged: { round: 'b', into: 'a', extra: [] } }),
      L({ merged: { round: 'a', into: 'b', extra: [] } }),
    ];
    expect(keptRound(view(lines), 'a')?.def.id).toBe('a');
    expect(resultGroups(lines)('a')).toBe('a');
  });

  it('orders checks by their openings when the older check plans later (#795)', () => {
    const rounds = view([
      L({ opening: { id: 'A', kind: 'deep', by: 'a' } }),
      L({ opening: { id: 'B', kind: 'first', by: 'b' } }, 'b'),
      L({ plan: plan('B', 'first', [], { by: 'b' }) }, 'b'),
      L({ plan: plan('A', 'deep', []) }),
    ]);
    expect(isLatestCheck(rounds, 'A')).toBe(false);
    expect(isLatestCheck(rounds, 'B')).toBe(true);
  });

  it('a recheck of chosen items does not make an earlier check of everything stale (#1739)', () => {
    const rounds = view([
      L({ plan: plan('A', 'quick', [item('x')]) }),
      L({ plan: plan('B', 'items', [item('y')]) }),
    ]);
    expect(isLatestCheck(rounds, 'A')).toBe(true);
    expect(isLatestCheck(rounds, 'B')).toBe(true);
  });

  it('a check is rechecked-since only by chosen-item rounds that began after it (#1739)', () => {
    const later = view([L({ plan: plan('A', 'quick', [item('x')]) }), L({ plan: plan('B', 'items', [item('x')]) })]);
    expect(recheckedSince(later, 'A')).toBe(true);
    expect(recheckedSince(later, 'B')).toBe(false);
    const earlier = view([L({ plan: plan('B', 'items', [item('x')]) }), L({ plan: plan('A', 'quick', [item('x')]) })]);
    expect(recheckedSince(earlier, 'A')).toBe(false);
    // a merged check counts from its first round
    const merged = view([
      L({ plan: plan('A', 'quick', [item('x')]) }), L({ plan: plan('M', 'quick', [item('y')]) }),
      L({ plan: plan('B', 'items', [item('x')]) }), L({ merged: { round: 'M', into: 'A', extra: [] } }),
    ]);
    expect(recheckedSince(merged, 'A')).toBe(true);
    // a check opened before a recheck began first, even when its plan was written after the recheck's
    const open = (id: string) => L({ opening: { id, kind: 'quick', by: 'a' } });
    const openedFirst = view([
      open('A'), L({ plan: plan('B', 'items', [item('x')]) }), L({ plan: plan('A', 'quick', [item('x')]) }),
    ]);
    expect(recheckedSince(openedFirst, 'A')).toBe(true);
    // a recheck opened before the check began first, even when planned after the check's plan: it is not later
    const recheckFirst = view([
      open('B'), open('A'), L({ plan: plan('A', 'quick', [item('x')]) }), L({ plan: plan('B', 'items', [item('x')]) }),
    ]);
    expect(recheckedSince(recheckFirst, 'A')).toBe(false);
  });

  it('a chosen finding is settled by the standard model, as in a deep check (#1739)', () => {
    const finding: Piece = { key: 'finding:f1' };
    const fast = { round: 'R', stage: 'fast' as const, findings: [{ finding: 'f1', stands: true, marked: false }] };
    const log = view([L({ plan: plan('R', 'items', [finding]) }), L({ verified: fast })]);
    expect(need(log.rounds.get('R')!, factsOf(log, log.rounds.get('R')!), finding)).toBe('standard');
  });

  it('an opening ends with its round line, a done that names it, a merge or an abandonment; a round ends done, merged or abandoned', () => {
    const v = view([L({ opening: { id: 'r1', kind: 'first', by: 'a' } }), L({ opening: { id: 'r2', kind: 'quick', by: 'b' } }, 'b'), L({ opening: { id: 'r3', kind: 'first', by: 'a' } }),
      L({ plan: plan('r1', 'first', [item('x')]) }), L({ done: { items: [], opening: 'r2' } }, 'b'), L({ merged: { round: 'r3', into: 'r1', extra: [item('y')] } })]);
    expect([...v.openings.values()].map((o) => o.ended)).toEqual([true, true, true]);
    const r1 = v.rounds.get('r1')!; expect(r1.end).toBeNull(); expect([...r1.ids].sort()).toEqual(['r1', 'r3']); expect(r1.pieces.map((p) => p.key)).toEqual(['item:x', 'item:y']);
    const w = view([...v.lines, L({ abandoned: { round: 'r1' } })]); expect(w.rounds.get('r1')!.end).toEqual({ kind: 'abandoned' });
  });

  it('members join, renew and leave; a member line after `left` is a rejoin', () => {
    const v = view([L({ plan: plan('r', 'first', []) }), L({ member: { round: 'r', pc: 'a', epoch: 1, ok: true } }), L({ member: { round: 'r', pc: 'b', epoch: 1, ok: false } }, 'b'), L({ left: { round: 'r', pc: 'a' } })]);
    const r = v.rounds.get('r')!; expect([...r.members.keys()]).toEqual(['a', 'b']); expect(r.left.has('a')).toBe(true); expect(r.members.get('b')!.ok).toBe(false);
    expect(view([...v.lines, L({ member: { round: 'r', pc: 'a', epoch: 2, ok: true } })]).rounds.get('r')!.left.has('a')).toBe(false);
  });
});

describe('what each piece still needs', () => {
  it.each(['source first', 'destination first'])('keeps completed work through two merges (%s)', (order) => {
    const known = item('known');
    const pending = item('pending');
    const initial = ['A', 'B', 'C'].map((id) => L({ plan: plan(id, 'quick', [known, pending]) }));
    initial.push(L({ item: 'known', result: 'ok', round: 'C' }, 'c'));
    const intoB = { round: 'C', into: 'B', extra: [] };
    const intoA = { round: 'B', into: 'A', extra: [] };
    const single = view([...initial, L({ merged: intoB })]);
    const middle = single.rounds.get('B')!;
    expect(need(middle, factsOf(single, middle), known)).toBeNull();

    const merges = order === 'source first' ? [intoB, intoA] : [intoA, intoB];
    const nested = view([...initial, ...merges.map((merged) => L({ merged })), L({ merged: intoB }, 'b')]);
    const kept = nested.rounds.get('A')!;
    const facts = factsOf(nested, kept);
    expect(need(kept, facts, known)).toBeNull();
    expect(need(kept, facts, pending)).toBe('check');
    expect([...kept.ids].sort()).toEqual(['A', 'B', 'C']);
  });

  it.each(['source first', 'destination first'])('keeps pending pieces added by a nested merge (%s)', (order) => {
    const items = portfolioQuestions().map((text, index) => ({ ...item(`q${index}`), text }));
    const shared = items.slice(0, -120);
    const extra = items.slice(-120);
    const initial = [
      L({ plan: plan('A', 'quick', shared) }),
      L({ plan: plan('B', 'quick', shared) }, 'b'),
      L({ plan: plan('C', 'quick', items) }, 'c'),
      ...shared.map((piece) => L({ item: piece.key.slice(5), result: 'ok', round: 'C' }, 'c')),
    ];
    const intoB = { round: 'C', into: 'B', extra };
    const intoA = { round: 'B', into: 'A', extra: [] };
    const merges = order === 'source first' ? [intoB, intoA] : [intoA, intoB];
    const log = view([...initial, ...merges.map((merged) => L({ merged })), L({ merged: intoB }, 'b')]);
    const kept = log.rounds.get('A')!;
    expect(undone(kept, factsOf(log, kept))).toEqual(extra);
  });

  it('keeps a merge into an opening once the kept round is planned', () => {
    const log = view([
      L({ opening: { id: 'A', kind: 'first', by: 'a' } }),
      L({ opening: { id: 'B', kind: 'first', by: 'b' } }, 'b'),
      L({ merged: { round: 'B', into: 'A', extra: [] } }, 'b'),
      L({ plan: plan('A', 'first', [item('known')]) }),
    ]);
    expect(log.openings.get('B')?.ended).toBe(true);
    expect([...log.rounds.get('A')!.ids].sort()).toEqual(['A', 'B']);
  });

  it('a first pass checks flagged items and escalates findings the fast model doubts', () => {
    const pieces = [item('x', 'glance'), item('y', 'glance'), { key: 'finding:f1' }, { key: 'finding:f2' }];
    const needsOf = (...lines: RLine[]) => {
      const log = view([L({ plan: plan('r', 'first', pieces) }), ...lines]);
      const round = log.rounds.get('r')!;
      return pieces.map((piece) => need(round, factsOf(log, round), piece));
    };
    expect(needsOf()).toEqual(['glance', 'glance', 'fast', 'fast']);
    const looks = lookedLine('r', [['x', false], ['y', false]]);
    const checked = L({ item: 'x', result: 'ok', round: 'r' });
    const fast = L({ verified: { round: 'r', stage: 'fast', findings: [
      { finding: 'f1', stands: true, marked: false },
      { finding: 'f2', stands: null, marked: false },
    ] } });
    expect(needsOf(looks, checked, fast)).toEqual([null, 'check', null, 'standard']);
    const gap = L({ item: 'y', result: 'gap', round: 'r' });
    const standard = L({ verified: { round: 'r', stage: 'standard', findings: [
      { finding: 'f2', stands: false, marked: true },
    ] } });
    expect(needsOf(looks, checked, fast, gap, standard)).toEqual([null, null, null, null]);
  });

  it('a quick check: a look that passes is done unless sampled; a sample waits until every look is in; a skipped piece is done', () => {
    const items = Array.from({ length: 12 }, (_, i) => item(`i${i}`, 'glance')); const P = plan('r', 'quick', [...items, { key: 'finding:f' }], { block: 20 });
    const looks = passingLooks('r', items.slice(0, 11));
    let v = view([L({ plan: P }), looks]); let R = v.rounds.get('r')!; let f = factsOf(v, R);
    // One look and the finding's fast answer are not in yet.
    expect(need(R, f, items[0])).toBe('wait');
    expect(sampled(R, f, items[0].key)).toBeNull();
    v = view([...v.lines, L({ skipped: { round: 'r', key: 'item:i11', why: 'It is no longer on the checklist' } }), L({ verified: { round: 'r', stage: 'fast', findings: [{ finding: 'f', stands: true, marked: false }] } })]);
    R = v.rounds.get('r')!; f = factsOf(v, R);
    // twelve passed (eleven items and the finding): 10 percent, but at least 5
    const drawn = R.pieces.filter((p) => sampled(R, f, p.key));
    expect(drawn.length).toBe(5);
    for (const p of R.pieces) expect(need(R, f, p)).toBe(p.key === 'item:i11' ? null : drawn.includes(p) ? (p.key.startsWith('item:') ? 'sample' : 'standard') : null);
  });

  it('a quick check: an item its look flagged waits for its full check until every look is in (#131)', () => {
    const items = Array.from({ length: 4 }, (_, i) => item(`i${i}`, 'glance'));
    const P = plan('r', 'quick', items, { block: 2 });
    const looked = (pairs: [string, boolean][], pc = 'a') => lookedLine('r', pairs, pc);
    const flagged = looked([['i0', false], ['i1', true]]);
    let v = view([L({ plan: P }), flagged]);
    let R = v.rounds.get('r')!;
    // the second block's looks are not in yet, perhaps on the other PC: its flags could still join this call
    expect(R.pieces.map((p) => need(R, factsOf(v, R), p))).toEqual(['wait', 'wait', 'glance', 'glance']);
    v = view([...v.lines, looked([['i2', false], ['i3', true]], 'b')]);
    R = v.rounds.get('r')!;
    expect([items[0], items[2]].map((p) => need(R, factsOf(v, R), p))).toEqual(['check', 'check']);
    // a look skipped (the item left the checklist) is not waited for
    const skipped = L({ skipped: { round: 'r', key: 'item:i2', why: 'It is no longer on the checklist' } });
    v = view([L({ plan: P }), flagged, skipped, looked([['i3', true]])]);
    R = v.rounds.get('r')!;
    expect(need(R, factsOf(v, R), items[0])).toBe('check');
  });

  it('the sample is drawn by hash from the round id: the same on every PC, whoever did the looks; and a different round draws differently', () => {
    const items = Array.from({ length: 30 }, (_, i) => item(`i${i}`, 'glance'));
    const lines = (id: string, pc: string) => [
      L({ plan: plan(id, 'quick', items, { block: 30 }) }),
      passingLooks(id, items, pc),
    ];
    const pick = (id: string, pc: string) => { const v = view(lines(id, pc)); const R = v.rounds.get(id)!; const f = factsOf(v, R); return R.pieces.filter((p) => sampled(R, f, p.key)).map((p) => p.key); };
    expect(pick('r1', 'a')).toEqual(pick('r1', 'b')); expect(pick('r1', 'a').length).toBe(5); expect(pick('r1', 'a')).not.toEqual(pick('r2', 'a'));
  });

  it('the sample is drawn once for a round and its facts, and drawn again when a merge adds pieces to the round', () => {
    const items = Array.from({ length: 60 }, (_, i) => item(`i${i}`, 'glance'));
    const v = view([L({ plan: plan('r', 'quick', items.slice(0, 50), { block: 60 }) }), passingLooks('r', items)]);
    const R = v.rounds.get('r')!;
    const f = factsOf(v, R);
    const drawn = () => R.pieces.filter((p) => sampled(R, f, p.key)).map((p) => p.key);
    // fifty passed: a flat 5
    const before = drawn();
    expect(before.length).toBe(5);
    // A merge adds pieces to the same round and facts.
    for (const piece of items.slice(50)) R.pieces.push(piece);
    const fresh = view([L({ plan: plan('r', 'quick', items, { block: 60 }) }), passingLooks('r', items)]);
    const F = fresh.rounds.get('r')!;
    const ff = factsOf(fresh, F);
    expect(drawn()).toEqual(F.pieces.filter((p) => sampled(F, ff, p.key)).map((p) => p.key));
    expect(drawn()).toHaveLength(5);
    // Another round asked with these facts draws by the same rule, not by the kept draw.
    const otherLog = view([L({ plan: plan('r2', 'quick', items, { block: 60 }) }), passingLooks('r2', items)]);
    const other = otherLog.rounds.get('r2')!;
    expect(other.pieces.filter((p) => sampled(other, ff, p.key)).map((p) => p.key)).not.toEqual(drawn());
  });
});

describe('two lines for one piece', () => {
  it('the one whose effect was written counts, otherwise the PC whose id sorts first: the same everywhere', () => {
    const ok = L({ item: 'x', result: 'ok', round: 'r' }, 'a'), raised = L({ item: 'x', result: 'finding', finding: 'f', round: 'r' }, 'b'), gap = L({ item: 'x', result: 'gap', round: 'r' }, 'c');
    const eff = (l: RLine) => l.result === 'finding';
    expect(counts(ok, raised, eff)).toBe(raised); expect(counts(raised, ok, eff)).toBe(raised); expect(counts(gap, ok, eff)).toBe(ok); expect(counts(ok, gap, eff)).toBe(ok);
    const v = view([L({ plan: plan('r', 'first', [item('x')]) }), gap, ok]); expect(factsOf(v, v.rounds.get('r')!).get('item:x')!.result).toBe(ok);
    const m = view([L({ plan: plan('r', 'quick', [{ key: 'finding:f' }]) }), L({ verified: { round: 'r', stage: 'standard', findings: [{ finding: 'f', stands: false, marked: false }] } }, 'a'), L({ verified: { round: 'r', stage: 'standard', findings: [{ finding: 'f', stands: false, marked: true }] } }, 'b')]);
    expect(factsOf(m, m.rounds.get('r')!).get('finding:f')!.standard).toMatchObject({ marked: true, pc: 'b' });
  });
});

describe('who owns what', () => {
  it('blocks are cut per first stage, in list order; the owner is the same on every PC and moves only what the leaver had', () => {
    const P = plan('r', 'quick', [item('a', 'glance'), item('b', 'check'), item('c', 'glance'), item('d', 'glance'), { key: 'finding:f' }], { block: 2 });
    const R = view([L({ plan: P })]).rounds.get('r')!; const b = blockOf(R);
    expect(R.pieces.map((p) => unitOf(b, p))).toEqual(['block:glance:0', 'block:check:0', 'block:glance:0', 'block:glance:1', 'finding:f']);
    const units = Array.from({ length: 200 }, (_, i) => `u${i}`); const two = units.map((u) => owner(u, ['pc1', 'pc2'])); const three = units.map((u) => owner(u, ['pc1', 'pc2', 'pc3']));
    expect(two.filter((x) => x === 'pc1').length).toBeGreaterThan(60); expect(two.filter((x) => x === 'pc2').length).toBeGreaterThan(60);           // shared out about evenly
    expect(units.filter((_, i) => three[i] !== 'pc3' && three[i] !== two[i]).length).toBe(0);                                                      // a third PC takes only its own share
  });
});

describe('finding ids', () => {
  it('a fixed id is ULID-shaped and the same for the same deal, documents and item', () => {
    const id = findingIdFor('d1', docsHash(['doc_1', 'doc_2']), 'b1'); expect(id).toMatch(/^f_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(findingIdFor('d1', docsHash(['doc_2', 'doc_1']), 'b1')).toBe(id); expect(findingIdFor('d1', docsHash(['doc_1']), 'b1')).not.toBe(id); expect(findingIdFor('d2', docsHash(['doc_1', 'doc_2']), 'b1')).not.toBe(id);
  });
});

describe('the looked line (#1553)', () => {
  const found = {
    item: 'x',
    result: 'finding' as const,
    same: false,
    docs: ['d1'],
    where: [{ doc: 'a.pdf', docId: 'd1', loc: 'p. 1', quote: 'q' }],
  };

  it('gives each item its look: result, documents and places; of two PCs the lower id counts; '
    + 'it counts as a step and as work', () => {
    const P = plan('r', 'first', [item('x', 'glance')]);
    const high = L({ looked: { round: 'r', items: [{ item: 'x', result: 'ok', same: true, docs: ['d9'] }] } }, 'b');
    const low = L({ looked: { round: 'r', items: [found] } }, 'a');
    const v = view([L({ plan: P }), high, low]); const R = v.rounds.get('r')!;
    const look = factsOf(v, R).get('item:x')!.look!;
    expect(look).toMatchObject({ result: 'finding', same: false, docs: ['d1'], pc: 'a' });
    expect(look.where).toEqual(found.where);
    expect(roundOfWork(low)).toBe('r');
  });
});

describe('a look leads every check but a deep one (#1553)', () => {
  type Result = LookedItem['result'];
  const lookOf = (id: string, result: Result, same = result === 'ok' || result === 'gap'): LookedItem =>
    ({ item: id, result, same, docs: result === 'weak' ? [] : ['d1'], ...(same ? { was: result as 'ok' | 'gap' } : {}) });
  const lines = (round: string, items: LookedItem[], pc = 'a') => L({ looked: { round, items } }, pc);
  /** a look's pass is written as a result right after the look line, as the PC that looked does (`lookAt`) */
  const passesOf = (more: RLine[]) => more.flatMap((l) => (l.looked?.items ?? [])
    .filter((x) => x.same && (x.result === 'ok' || x.result === 'gap'))
    .map((x) => L({ item: x.item, result: x.result as 'ok' | 'gap', round: 'r', pass: true }, l.pc)));
  const needs = (kind: RoundDef['kind'], pieces: Piece[], ...more: RLine[]) => {
    const v = view([L({ plan: plan('r', kind, pieces, { block: 1000 }) }), ...more, ...passesOf(more)]);
    const R = v.rounds.get('r')!;
    const f = factsOf(v, R);
    return R.pieces.map((p) => need(R, f, p));
  };
  const fresh = (count: number) => Array.from({ length: count }, (_, i) => item(`i${i}`, 'glance'));

  it.each(['first', 'quick', 'rest'] as const)(
    'a %s round starts each item at its look; a flagged one waits for every look', (kind) => {
    const pieces = fresh(2);
    expect(needs(kind, pieces)).toEqual(['glance', 'glance']);
    expect(needs(kind, pieces, lines('r', [lookOf('i0', 'finding')]))).toEqual(['wait', 'glance']);
    expect(needs(kind, pieces, lines('r', [lookOf('i0', 'finding'), lookOf('i1', 'ok')]))).toEqual(['check', 'sample']);
  });

  it('a first pass spot-checks a flat 5 of its ok passes (all of 3), the same on every PC', () => {
    for (const [count, drawn] of [[3, 3], [40, 5], [2000, 5]] as const) {
      const pieces = fresh(count); const ok = lines('r', pieces.map((p) => lookOf(p.key.slice(5), 'ok')));
      const alone = needs('first', pieces, ok); expect(alone.filter((x) => x === 'sample').length).toBe(drawn);
      expect(alone.every((x) => x === 'sample' || x === null)).toBe(true);
      expect(needs('first', pieces, lines('r', pieces.map((p) => lookOf(p.key.slice(5), 'ok')), 'b'))).toEqual(alone);
    }
  });

  it('a gap look is always rechecked; a held or weak look and a deep check are not sampled', () => {
    const pieces = fresh(10);
    const all = lines('r', pieces.map((p, i) => lookOf(p.key.slice(5), i < 6 ? 'gap' : i < 8 ? 'held' : 'weak')));
    const out = needs('quick', pieces, all);
    expect(out.slice(0, 6)).toEqual(Array(6).fill('sample'));
    expect(out.slice(6)).toEqual(['check', 'check', 'check', 'check']);
    expect(needs('deep', [item('x', 'check')])).toEqual(['check']);
    expect(needs('deep', [item('x', 'check')], L({ item: 'x', result: 'ok', round: 'r' }))).toEqual([null]);
  });

  it.each(['first', 'quick', 'rest'] as const)(
    'a %s round rechecks all 2,000 gap looks and spot-checks a flat 5 of 2,000 ok looks beside them', (kind) => {
    const gaps = Array.from({ length: 2000 }, (_, i) => item(`g${i}`, 'glance'));
    const oks = Array.from({ length: 2000 }, (_, i) => item(`o${i}`, 'glance'));
    const looks = lines('r', [
      ...gaps.map((p) => lookOf(p.key.slice(5), 'gap')), ...oks.map((p) => lookOf(p.key.slice(5), 'ok')),
    ]);
    const out = needs(kind, [...gaps, ...oks], looks);
    expect(out.slice(0, 2000)).toEqual(Array(2000).fill('sample'));
    expect(out.slice(2000).filter((x) => x === 'sample').length).toBe(5);
  });

  it('a weak look that agrees with a recorded gap is rechecked; one on a recorded ok is not', () => {
    const pieces = [item('a', 'glance'), item('b', 'glance')];
    const weak = (id: string, was: 'ok' | 'gap'): LookedItem =>
      ({ item: id, result: 'weak', same: true, docs: [], was });
    expect(needs('quick', pieces, lines('r', [weak('a', 'gap'), weak('b', 'ok')]))).toEqual(['sample', null]);
  });

  it('a gap whose recheck is in is done', () => {
    const pieces = [item('a', 'glance')];
    const sample = L({ sample: { round: 'r', key: 'item:a', before: 'gap', after: 'gap' } });
    expect(needs('quick', pieces, lines('r', [lookOf('a', 'gap')]), sample)).toEqual([null]);
  });

  it('does not count retired look records as work', () => {
    const line = { ...L({}), glanced: { round: 'r', items: [{ item: 'b', same: true, was: 'ok' }] } };
    expect(roundOfWork(line)).toBeUndefined();
    expect(needs('quick', [item('b', 'glance')], line)).toEqual(['glance']);
  });

  it('a result with no look yet leaves the sample unknown: every PC draws from the same pool', () => {
    const pieces = fresh(2);
    const settledOne = L({ item: 'i1', result: 'ok', round: 'r' });
    expect(needs('first', pieces, lines('r', [lookOf('i0', 'ok')]), settledOne)).toContain('wait');
  });

  it('the sample does not change as results arrive, whichever PC wrote them', () => {
    const pieces = fresh(60);
    const looks = pieces.map((p) => lines('r', [lookOf(p.key.slice(5), 'ok')], 'a'));
    const drawn = (...more: RLine[]) => needs('first', pieces, ...looks, ...more)
      .map((x, i) => (x === 'sample' ? i : -1))
      .filter((i) => i >= 0);
    const before = drawn();
    expect(before.length).toBe(5);
    // a sample settled by the other PC: its line replaces the look's pass, and the item stays in the sample
    const settled = before.map((i) => L({ item: pieces[i].key.slice(5), result: 'ok', round: 'r' }, 'b'));
    expect(drawn(...settled)).toEqual(before);
  });
});

describe('a sample settles again an item its look passed (#1553)', () => {
  const at = (o: Partial<RLine>, pc = 'a') => L({ item: 'x', round: 'r', ...o }, pc);
  const resultOf = (...lines: RLine[]) => {
    const v = view([L({ plan: plan('r', 'first', [item('x', 'glance')]) }), ...lines]); const R = v.rounds.get('r')!;
    return factsOf(v, R).get('item:x')!.result!.result;
  };

  it('a later line from the same PC beats the look\'s pass, whichever order they are read in; '
    + 'a finding still beats a pass', () => {
    const pass = at({ result: 'ok', pass: true });
    const gap = at({ result: 'gap' });
    const found = at({ result: 'finding' });
    expect(resultOf(pass, gap)).toBe('gap');
    expect(resultOf(gap, pass)).toBe('gap');
    expect(resultOf(pass, found)).toBe('finding');
  });

  it('a pass from the PC that sorts first does not beat another PC\'s settled line; two passes go by PC id', () => {
    expect(resultOf(at({ result: 'ok', pass: true }, 'a'), at({ result: 'unsettled' }, 'b'))).toBe('unsettled');
    expect(resultOf(at({ result: 'ok', pass: true }, 'b'), at({ result: 'gap', pass: true }, 'a'))).toBe('gap');
  });
});

describe('liveness, by this PC\'s own clock', () => {
  it('a PC is live while its lines grow; work in a round is judged by piece lines, not renewals; what was seen is kept across a restart', () => {
    let t = 1000; const kept = { text: null as string | null }; const keep = { read: () => kept.text, write: (s: string) => { kept.text = s; } };
    const ob = new Observer(() => t, keep); const lines: RLine[] = [L({ member: { round: 'r', pc: 'b', epoch: 1, ok: true } }, 'b')];
    ob.observe(lines); expect(ob.live('b', 100)).toBe(true); t += 150; expect(ob.live('b', 100)).toBe(false);
    lines.push(L({ member: { round: 'r', pc: 'b', epoch: 1, ok: true } }, 'b')); ob.observe(lines); expect(ob.live('b', 100)).toBe(true);
    expect(t - ob.lastWork('r', 'b')).toBe(150);                                                                                      // renewals do not count as work
    lines.push(L({ item: 'x', result: 'ok', round: 'r' }, 'b')); ob.observe(lines); expect(ob.lastWork('r', 'b')).toBe(t);
    // after a restart the same lines are not news: a PC quiet before the restart stays quiet
    t += 500; const again = new Observer(() => t, keep); again.observe(lines); expect(again.live('b', 100)).toBe(false); expect(again.quietSince('b')).toBe(1150);
    // out of touch: nobody goes quiet in this PC's eyes
    again.observe(lines, true); expect(again.live('b', 100)).toBe(true);
  });
});
