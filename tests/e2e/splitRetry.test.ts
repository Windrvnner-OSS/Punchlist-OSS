// @vitest-environment node
import fs from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../deadlines';
import { FAST, aiOf, allEnded, logOf, pair, roots, roundsOf, until } from './splitKit';

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

async function expectCappedBackoff(
  advance: (ms: number) => Promise<void>, now: () => number, stamps: () => number[],
) {
  const expected = [now()];
  expect(stamps()).toEqual(expected);
  for (const delay of [100, 200, 400, 800, 800]) {
    await advance(delay - 1);
    expect(stamps()).toEqual(expected);
    await advance(1);
    expected.push(now());
    // the retry starts on the tick and writes its claim a moment later: wait for that claim, not for time
    await until('the retry to claim its pieces', () => stamps().length === expected.length, 10_000);
    expect(stamps()).toEqual(expected);
  }
}

it('11f. a lone check backs off while signed out and resumes as soon as someone signs in', async () => {
  const retryFirst = 100;
  const retryMax = 800;
  const retryEvery = 60_000;
  const watch = FAST.watch!;
  let now = Date.now();
  let out = false;
  const q = await pair({
    items: 30, one: true, scriptA: { signedOut: () => out },
    nowA: () => now, clockA: () => new Date(now).toISOString(),
    timing: { retryFirst, retryMax, retryEvery },
  });
  const interval = globalThis.setInterval;
  const manual = vi.spyOn(globalThis, 'setInterval');
  try {
    resultValue(await aiOf(q.A).firstPass(q.dealId));
    await allEnded(q);
    let tick: (() => unknown) | undefined;
    manual.mockImplementation((run, delay, ...args) => {
      if (delay !== watch) return interval(run, delay, ...args);
      tick = run;
      return interval(() => undefined, delay);
    });
    const advance = async (ms: number) => {
      now += ms;
      expect(tick).toBeTypeOf('function');
      await tick!();
      await aiOf(q.A).settled();
    };
    const office = q.A.backend.installId;
    const claims = () => logOf(q.sync.A, q.dealId).filter((line) => line.claim?.pc === office);
    const before = claims().length;
    out = true;
    expect(await q.A.backend.ai.checkAll!({ dealId: q.dealId, deep: true })).toMatchObject({ ok: false });
    await aiOf(q.A).settled();
    const deep = [...roundsOf(q.sync.A, q.dealId).values()].filter((round) => round.def.kind === 'deep');
    expect(deep).toHaveLength(1);
    expect(deep[0].end).toBeNull();
    const roundId = deep[0].def.id;
    const first = now;
    const stamps = () => claims().slice(before).map((line) => Date.parse(line.at));
    await expectCappedBackoff(advance, () => now, stamps);
    out = false;
    await advance(retryMax);
    expect(now - first).toBeLessThan(retryEvery);
    await until('the same check to finish', async () => {
      await advance(0);
      return roundsOf(q.sync.A, q.dealId).get(roundId)?.end?.kind === 'done';
    });
  } finally {
    manual.mockRestore();
    await q.close();
  }
}, processTimeout);
