// @vitest-environment node
// An item's check finding that repeats an open advisor-report finding takes that finding instead of raising a second
// one, whichever pass wrote its finding first (the sweep's side is in advisorReports.test.ts).
import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/domain/model';
import type { Checklist } from '../../src/backend/ai';
import type { Repository } from '../../src/ports';
import { FA, IM, LOCKUP, MODEL, TS, flagIds } from './aiKit';
import { deal, finding, itemsIn, OK, recordsIn, setup, val, type Call } from './reviewKit';

const HEAD = 'This is a finding raised by checking one checklist item';
const ROOM = { d1: [FA, TS, IM, MODEL] };
const list = (n: number): Checklist => ({
  broad: Array.from({ length: n }, (_, i) => ({ id: `b${i}`, text: `Point ${i} of the finance documents` })),
  product: [], sector: [],
});
const isCover = (c: Call) => c.prompt.includes(HEAD);
/** a check that raises a finding on each flagged item, titled by the item, and a coverage call that `pick` answers */
const script = (pick: (raised: string, shown: string[]) => string, covers: Call[] = []) => (c: Call) => {
  if (isCover(c)) {
    covers.push(c);
    const raised = /Issue (b\d+)/.exec(c.prompt.split(HEAD)[1])?.[1] ?? '';
    const shown = recordsIn(c.prompt.split(HEAD)[0]).map((r) => r.tag);
    return { points: [{ p: 1, workstream: 'Legal', same: pick(raised, shown) }] };
  }
  return { items: itemsIn(c).map((it) => ({ id: it.tag, ...(/Point/.test(it.text) && flagged.has(idOf(it.text))
    ? { ...LOCKUP(c), title: `Issue ${idOf(it.text)}`, body: [`Words about ${idOf(it.text)}. [^1]`] } : OK(c)) })) };
};
const flagged = new Set<string>();
const idOf = (text: string) => `b${/Point (\d+)/.exec(text)![1]}`;
const findings = async (repo: Repository) =>
  val(await repo.list('finding', 'd1')).map((l) => l.envelope.data as Finding & { report?: string; itemId?: string });

async function run(
  n: number, flags: string[], reports: { id: string; extra?: object }[], pick: Parameters<typeof script>[0],
) {
  flagged.clear();
  for (const f of flags) flagged.add(f);
  const covers: Call[] = [];
  const s = setup(script(pick, covers), ROOM, { flags: flagIds(flags), checklist: () => list(n) });
  await deal(s.repo);
  for (const r of reports) await finding(s.repo, r.id, `Report issue ${r.id}`, { report: FA.docId, ...r.extra });
  val(await s.ai.firstPass('d1'));
  return { s, covers, lines: val(await s.ai.checklist('d1')) };
}

describe('a check finding that repeats an advisor-report finding', () => {
  it('takes that finding: no second finding, the item names it, the check\'s sources are added', async () => {
    const { s, covers, lines } = await run(12, ['b1'], [{ id: 'f_adv' }], () => 'f_adv');
    const stored = await findings(s.repo);
    expect(stored.map((f) => f.id)).toEqual(['f_adv']);
    expect(stored[0].itemId).toBe('b1');
    expect(stored[0].sources.length).toBeGreaterThan(0);
    expect(covers).toHaveLength(1);
    expect(lines.find((l) => l.id === 'b1')).toMatchObject({ result: 'finding', findingId: 'f_adv' });
    const note = lines.find((l) => l.id === 'b1')?.why;
    expect(note).toContain('Covered by an advisor-report finding. The check found: Issue b1');
  });

  it('raises its own finding when the model names none', async () => {
    const { s } = await run(12, ['b1'], [{ id: 'f_adv' }], () => '');
    const stored = await findings(s.repo);
    expect(stored).toHaveLength(2);
    expect(stored.find((f) => f.id === 'f_adv')?.itemId).toBeUndefined();
  });

  it('asks nothing when no advisor-report finding is open', async () => {
    const { covers, s } = await run(12, ['b1'], [
      { id: 'f_closed', extra: { status: 'closed' } }, { id: 'f_plain', extra: { report: undefined } },
    ], () => 'f_closed');
    expect(covers).toHaveLength(0);
    expect(await findings(s.repo)).toHaveLength(3);
  });

  it('120 items, 12 findings, 3 of them covered by the 40 open report findings: 9 new and 3 taken', async () => {
    const flags = Array.from({ length: 12 }, (_, i) => `b${i * 10}`);
    const taken = new Map([['b0', 'f_7'], ['b50', 'f_21'], ['b110', 'f_39']]);
    const reports = Array.from({ length: 40 }, (_, i) => ({ id: `f_${i}` }));
    const { s, covers } = await run(120, flags, reports, (raised, shown) => {
      const id = taken.get(raised) ?? '';
      expect(id === '' || shown.includes(id)).toBe(true);
      return id;
    });
    const stored = await findings(s.repo);
    expect(covers).toHaveLength(12);
    expect(stored).toHaveLength(40 + 9);
    expect(stored.filter((f) => f.report && f.itemId).map((f) => `${f.id}:${f.itemId}`).sort())
      .toEqual(['f_21:b50', 'f_39:b110', 'f_7:b0']);
  });

  it('two items on one issue both name the one finding, and a second check asks nothing more', async () => {
    const { s, covers } = await run(12, ['b1', 'b2'], [{ id: 'f_adv' }], () => 'f_adv');
    const stored = await findings(s.repo);
    expect(stored.map((f) => f.id)).toEqual(['f_adv']);
    expect(stored[0].itemId).toBe('b1');
    const lines = val(await s.ai.checklist('d1'));
    expect(lines.filter((l) => ['b1', 'b2'].includes(l.id))).toMatchObject(
      [{ findingId: 'f_adv' }, { findingId: 'f_adv' }]);
    const before = covers.length;
    val(await s.ai.firstPass('d1'));
    expect(covers).toHaveLength(before);
    expect((await findings(s.repo)).map((f) => f.id)).toEqual(['f_adv']);
  });

  it('a later check of the same item raises nothing more and asks nothing more', async () => {
    const { s, covers } = await run(12, ['b1'], [{ id: 'f_adv' }], () => 'f_adv');
    const before = covers.length;
    val(await s.ai.firstPass('d1'));
    expect(covers).toHaveLength(before);
    expect((await findings(s.repo)).map((f) => f.id)).toEqual(['f_adv']);
  });
});
