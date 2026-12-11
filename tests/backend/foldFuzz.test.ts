/**
 * 3,000 random version graphs of one question, made by three PCs: drafts asked for, written and discarded, closes and
 * reopens, workstreams, typed responses, Use as response, choices between versions and deletes. Each is read again on four
 * other sets of clocks and in four other orders, and must read the same; and a version that changed something other than
 * the draft must still be shown.
 */
import { describe, it, expect } from 'vitest';
import { Combined, type Line, type RecChange } from '../../src/backend/changeLog';
import { sameContent } from '../../src/domain/versions';

// a small seeded random number generator, so every run makes the same graphs
function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
type D = { status: string; workstream: string; response: string; draft?: any };
type V = { ver: string; base: string[]; data?: D; del?: true; pc: string };
const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 10, 0, 0) + s * 1000).toISOString();
const bare = (d: any) => ({ ...d, draft: undefined });

function gen(seed: number, n: number) {
  const r = rng(seed); const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const vs: V[] = [{ ver: 'O', base: [], data: { status: 'open', workstream: '', response: '' }, pc: 'A' }];
  let op = 0;
  for (let i = 0; i < n; i++) {
    const live = vs.filter((v) => !v.del);
    const b = pick(live); const d = b.data!; const pc = pick(['A', 'B', 'C']); const ver = `v${i}`;
    const k = r();
    let nd: D | null = null; let base = [b.ver];
    if (k < 0.18) nd = { ...d, draft: { status: 'pending', text: '', opId: `op${++op}` } };
    else if (k < 0.33) { if (d.draft?.status === 'pending') nd = { ...d, draft: { status: 'found', text: 't' + d.draft.opId, opId: d.draft.opId } }; }
    else if (k < 0.43) { if (d.draft) { nd = { ...d }; delete nd.draft; } }
    else if (k < 0.55) nd = { ...d, status: d.status === 'closed' ? 'open' : 'closed' };
    else if (k < 0.67) nd = { ...d, workstream: pick(['', 'Legal', 'Tax']) };
    else if (k < 0.75) { if (d.draft?.status === 'found') { nd = { ...d, response: d.draft.text, status: 'answered' }; delete nd.draft; } }
    else if (k < 0.85) { const o = pick(live); if (o !== b && !o.del) { base = [b.ver, o.ver]; nd = pick([b, o]).data!; } }
    else if (k < 0.88) { vs.push({ ver, base, del: true, pc }); continue; }
    else nd = { ...d, response: pick(['x', 'y']) };   // a typed response
    if (nd) vs.push({ ver, base, data: nd, pc });
  }
  return vs;
}

function toLines(vs: V[], clock: () => number): Line[] {
  const seq: Record<string, number> = {};
  return vs.map((v) => {
    const s = (seq[v.pc] = (seq[v.pc] ?? 0) + 1);
    const rec: RecChange = { kind: 'question', id: 'q1', ver: v.ver, base: v.base, ...(v.del ? { del: true as const } : { data: { id: 'q1', dealId: 'd1', text: 'Q', ...v.data } }) };
    return { v: 1, pc: v.pc, seq: s, at: at(Math.floor(clock() * 1000)), by: v.pc, from: v.pc, recs: [rec] };
  });
}
const summary = (c: Combined) => { const s = c.state('question', 'q1'); return { live: s.live, rev: s.rev, heads: s.heads.map((h) => (h.del ? 'DEL' : JSON.stringify({ ...(h.data as any) }))).sort() }; };

function folded(lines: Line[]) {
  const combined = new Combined();
  for (const line of lines) combined.add(line);
  return combined;
}

function clockDifference(seed: number, versions: V[], expected: string) {
  for (let trial = 0; trial < 4; trial++) {
    const lines = toLines(versions, rng(seed * 31 + trial));
    const actual = JSON.stringify(summary(folded(lines)));
    if (actual !== expected) return `seed ${seed}\n${JSON.stringify(versions)}\n${expected}\n${actual}`;
  }
}

function changesWithReadOrder(seed: number, lines: Line[], expected: string) {
  for (let trial = 0; trial < 4; trial++) {
    const shuffle = rng(seed * 13 + trial);
    const differentOrder = [...lines].sort(() => shuffle() - 0.5);
    if (JSON.stringify(summary(folded(differentOrder))) !== expected) return true;
  }
  return false;
}

function ancestors(version: V, byVersion: Map<string, V>) {
  const seen = new Set<string>();
  const pending = [version.ver];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(byVersion.get(id)?.base ?? []));
  }
  return seen;
}

function onlyDraftChangesSince(head: V, other: V, byVersion: Map<string, V>) {
  const seen = ancestors(other, byVersion);
  let current: V | undefined = head;
  while (current && !seen.has(current.ver)) {
    if (current.base.length !== 1) return false;
    const parent = byVersion.get(current.base[0]);
    if (!parent || parent.del || !sameContent(bare(parent.data), bare(current.data))) return false;
    current = parent;
  }
  return !!current;
}

function hiddenContent(versions: V[], combined: Combined) {
  const byVersion = new Map(versions.map((version) => [version.ver, version]));
  const used = new Set(versions.flatMap((version) => version.base));
  const heads = versions.filter((version) => !used.has(version.ver));
  if (heads.some((version) => version.del)) return;
  const shown = combined.state('question', 'q1').heads;
  for (const head of heads) {
    if (heads.some((other) => other !== head && onlyDraftChangesSince(head, other, byVersion))) continue;
    const history = ancestors(head, byVersion);
    // Identical content on another branch can be shown through that branch instead.
    const repeated = versions.some((other) =>
      !history.has(other.ver) && !other.del && sameContent(bare(other.data), bare(head.data)));
    if (repeated) continue;
    const expected = bare({ id: 'q1', dealId: 'd1', text: 'Q', ...head.data });
    if (!shown.some((version) => !version.del && sameContent(bare(version.data), expected))) return head;
  }
}

describe('a question’s draft folded into crossing versions, on random graphs', () => {
  const seedRanges = Array.from({ length: 6 }, (_, index) => ({ first: index * 500 + 1, last: (index + 1) * 500 }));
  it.each(seedRanges)('preserves clock, order and content invariants for seeds $first to $last', ({ first, last }) => {
    let clockFails = 0;
    let orderFails = 0;
    let lossFails = 0;
    let firstClock = '';
    let firstLoss = '';
    for (let seed = first; seed <= last; seed++) {
      const versions = gen(seed, 4 + (seed % 8));
      const lines = toLines(versions, rng(seed * 7));
      const combined = folded(lines);
      const expected = JSON.stringify(summary(combined));
      const clockFailure = clockDifference(seed, versions, expected);
      if (clockFailure) {
        clockFails++;
        firstClock ||= clockFailure;
      }
      if (changesWithReadOrder(seed, lines, expected)) orderFails++;
      const hidden = hiddenContent(versions, combined);
      if (hidden) {
        lossFails++;
        firstLoss ||= `seed ${seed} head ${hidden.ver}\n${JSON.stringify(versions)}\n${expected}`;
      }
    }
    expect({ clockFails, orderFails, lossFails }, `${firstClock}\n${firstLoss}`)
      .toEqual({ clockFails: 0, orderFails: 0, lossFails: 0 });
  });
});
