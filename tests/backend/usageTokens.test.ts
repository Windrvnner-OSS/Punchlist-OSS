// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { addToTally, addUse } from '../../src/backend/usageCount';
import type { UsageLine } from '../../src/ports/usage';
import { deal, itemsIn, OK, setup, val } from './reviewKit';
import { arrivals, base, items } from './arrivalEvidenceKit';

const ASK = (call: Parameters<typeof itemsIn>[0]) => ({
  items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })),
});

async function firstPassOf(report: boolean) {
  const result = setup(ASK, { d1: [base, ...arrivals.slice(0, 3)] }, {
    shared: undefined, installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  if (report) result.svc.usageOf = () => ({ input: 100, output: 7, cacheRead: 40, cacheWrite: 10 });
  await deal(result.repo);
  val(await result.ai.firstPass('d1'));
  await result.ai.settled();   // the reports sweep that follows a first pass has ended and logged its run
  return result;
}

// A first pass over the deal below is about 1.8 s of CPU on a quiet machine (no disk flushes), so a loaded CI runner
// takes it past vitest's 5 s default (5.1 s seen); three busy processes a core reproduce it. Only these tests wait
// longer.
const FIRST_PASS_DEADLINE_MS = 20_000;

describe('token usage', () => {
  it('adds the counts a service reports to the line of the call kind and model that made them', async () => {
    const { ai, svc, usage } = await firstPassOf(true);
    const lines = ai.usage();
    const calls = lines.reduce((sum, l) => sum + l.calls, 0);
    expect(calls).toBe(svc.calls.length);
    expect(lines.reduce((sum, l) => sum + l.inputTokens, 0)).toBe(100 * calls);
    expect(lines.reduce((sum, l) => sum + l.outputTokens, 0)).toBe(7 * calls);
    expect(lines.reduce((sum, l) => sum + l.cacheReadTokens, 0)).toBe(40 * calls);
    expect(lines.reduce((sum, l) => sum + l.cacheWriteTokens, 0)).toBe(10 * calls);
    expect(lines.reduce((sum, l) => sum + l.unreported, 0)).toBe(0);
    // each run's entry carries the same counts as the total
    const entered = usage.flatMap((e) => e.calls).reduce((sum, l) => sum + l.inputTokens, 0);
    expect(entered).toBe(100 * calls);
  }, FIRST_PASS_DEADLINE_MS);

  it('logs a call that no entry wraps as a run of its own kind', async () => {
    const { ai, svc, usage } = await firstPassOf(true);
    const before = usage.length;
    svc.script = () => '{"verdict":"yes","why":"x"}';
    await ai.addresses!({ question: 'Q?', answer: 'A.' } as never);
    expect(usage.length).toBe(before + 1);
    const own = { kind: 'addresses', calls: 1, inputTokens: 100 };
    expect(usage.at(-1)).toMatchObject({ run: 'addresses', calls: [own] });
  }, FIRST_PASS_DEADLINE_MS);

  it('counts a call whose service reported nothing as unreported, with no tokens', async () => {
    const { ai, svc } = await firstPassOf(false);
    const lines = ai.usage();
    expect(lines.reduce((sum, l) => sum + l.unreported, 0)).toBe(svc.calls.length);
    expect(lines.reduce((sum, l) => sum + l.inputTokens + l.outputTokens, 0)).toBe(0);
  }, FIRST_PASS_DEADLINE_MS);
});

it('keeps a connector attempt that carried no counts as unreported beside the counts of the one that did', () => {
  const tally = new Map<string, UsageLine>();
  const ask = { model: 'fast', prompt: 'q' };
  addToTally(tally, 'check', ask, 'ok', addUse({ input: 0, output: 0, unreported: 1 }, { input: 5, output: 3 }));
  expect(tally.get('check|fast')).toMatchObject({ calls: 1, inputTokens: 5, outputTokens: 3, unreported: 1 });
});
