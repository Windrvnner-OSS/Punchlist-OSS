// @vitest-environment node
// The check agent's runs go together, up to limits.modelAtOnce, and what each found is written in order: the same
// results as one run at a time, written even when a later run could not be asked (parallel checks, #1996).
import { describe, expect, it, vi } from 'vitest';
import { deal, doc, holdUntil, itemsIn, OK, setup, val } from './reviewKit';

const setting = vi.hoisted(() => ({ atOnce: 4 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelAtOnce() { return setting.atOnce; } };
  return { ...actual, control: { ...actual.control, limits } };
});

/** 2,000+ items: five hundred runs of four */
const MANY = Array.from({ length: 2_020 }, (_v, i) => ({ id: `m${i}`, text: `Lock-up point ${i}` }));
const DOCS = { d1: [doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] })] };
const AGENT_ASK = 'You are checking a batch of due-diligence';

/** a check of MANY with every agent call held for a moment, so runs that go together overlap; the busiest it got */
async function check(atOnce: number, o: { failRun?: number; noTools?: boolean } = {}) {
  const down = { run: o.failRun };
  setting.atOnce = atOnce;
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), DOCS, {
    checklist: () => ({ broad: MANY, product: [], sector: [] }),
    ...(o.noTools ? { toolCalls: 'native' as const } : {}),
  });
  let refused = 0;
  if (o.noTools) {
    s.svc.noTools = true;
    const converse = s.svc.converse.bind(s.svc);
    s.svc.converse = async (input, report) => {
      if (input.tools) refused++;
      return converse(input, report);
    };
  }
  let running = 0;
  let peak = 0;
  let runs = 0;
  let standardRunning = 0;
  let standardPeak = 0;
  const answer = s.svc.script;
  s.svc.script = async (input) => {
    if (!input.system?.includes(AGENT_ASK)) {
      // the standard model's reads of the documents a run cited stay one at a time
      standardRunning++;
      standardPeak = Math.max(standardPeak, standardRunning);
      await new Promise((resolve) => setTimeout(resolve, 1));
      standardRunning--;
      return answer(input);
    }
    if (!/This is turn 1 of/.test(input.prompt)) return answer(input);
    const mine = ++runs;
    running++;
    peak = Math.max(peak, running);
    // the first runs, as many as may go together, are held until they have all begun
    if (mine <= atOnce) await holdUntil(() => running >= atOnce);
    else await new Promise((resolve) => setTimeout(resolve, 2));
    running--;
    if (down.run === mine) throw Object.assign(new Error('service away'), { code: 'unreachable' });
    return answer(input);
  };
  await deal(s.repo);
  const first = await s.ai.firstPass('d1');
  /** the service is back: the check is asked again, and how many runs it asked this time */
  const again = async () => {
    down.run = undefined;
    const before = runs;
    const second = await s.ai.firstPass('d1');
    return { second, asked: runs - before };
  };
  return { s, first, refused: () => refused, peak: () => peak, standardPeak: () => standardPeak, again, total: () => runs };
}

const settled = async (s: Awaited<ReturnType<typeof check>>['s']) =>
  val(await s.ai.checklist('d1')).map((r) => [r.id, r.result, (r.sources ?? []).map((x) => x.docId)] as const)
    .sort(([a], [b]) => a.localeCompare(b));

describe('the check agent\'s runs at deal scale', () => {
  it('find out once that the model takes no tool calls, as one at a time would', async () => {
    const together = await check(4, { noTools: true });
    expect(val(together.first).unsettled).toEqual([]);
    const alone = await check(1, { noTools: true });
    expect(alone.refused()).toBeGreaterThan(0);
    expect(together.refused()).toBe(alone.refused());
    expect(together.s.agentCalls.length).toBe(alone.s.agentCalls.length);
  }, 120_000);

  it('go together up to the setting, and write the same results as one at a time', async () => {
    const together = await check(4);
    expect(val(together.first).unsettled).toEqual([]);
    expect(together.peak()).toBe(4);
    const alone = await check(1);
    expect(alone.peak()).toBe(1);
    expect(await settled(together.s)).toEqual(await settled(alone.s));
    // the same calls are made, and the standard model's reads still go one at a time
    expect(together.s.agentCalls.length).toBe(alone.s.agentCalls.length);
    expect(together.s.calls.length).toBe(alone.s.calls.length);
    expect(together.standardPeak()).toBe(1);
    expect((await settled(together.s)).length).toBe(MANY.length);
  }, 120_000);

  it('keep the batches that finished when a run could not be asked, so the next check skips them', async () => {
    const down = await check(4, { failRun: 300 });
    expect(down.first.ok).toBe(false);
    const askedBefore = down.total();
    const { second, asked } = await down.again();
    expect(val(second).unsettled).toEqual([]);
    // 2,020 items are 505 runs, five to a round batch of 20: the 59 batches before the failed run's are kept, so the
    // next check asks only the other 210 and never the runs that finished before
    expect(asked).toBeLessThanOrEqual(505 - 59 * 5);
    expect(askedBefore).toBeLessThanOrEqual(300 + 3);
    expect((await settled(down.s)).length).toBe(MANY.length);
  }, 120_000);
});
