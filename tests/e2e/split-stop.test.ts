// @vitest-environment node
// #2009: a caller's stop on two PCs that share a deal's checks, end to end on the real backend. The office's check
// began its own round while out of sync with the laptop, whose round has the lower id, so the office's round is merged
// into the laptop's. The office's caller stops: the office leaves the kept round, which the laptop is live in, so it
// is not written off; the laptop finishes it and its result is recorded.
import { afterAll, expect, it } from 'vitest';
import fs from 'node:fs';
import { withStopSignal } from '../../src/backend/signInToken';
import { aiOf, allEnded, logOf, pair, roots, roundsOf, until } from './splitKit';

afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const ITEMS = 120;

it('a stopped check whose round was merged into another PC\'s leaves the kept round, which the other PC finishes',
  async () => {
    const p = await pair({ items: ITEMS, scriptA: { delay: 40 }, scriptB: { delay: 40 } });
    try {
      const first = await aiOf(p.A).firstPass(p.dealId);
      expect(first.ok).toBe(true);
      await allEnded(p);
      const quickIn = (dir: string) => logOf(dir, p.dealId).find((l) => l.plan?.kind === 'quick')?.plan?.id as string;
      p.net.pause('both');
      // the laptop's round is begun first, so its id is the lower one, and it is the round that is kept
      const laptop = p.B.backend.ai.checkAll!({ dealId: p.dealId });
      await until('the laptop to begin its round', () => !!quickIn(p.sync.B), 20000);
      const stop = new AbortController();
      const office = withStopSignal(stop.signal, () => p.A.backend.ai.checkAll!({ dealId: p.dealId }));
      await until('the office to begin its round', () => !!quickIn(p.sync.A), 20000);
      const kept = quickIn(p.sync.B);
      p.net.resume();
      const officeId = p.A.backend.installId;
      const inKept = () => logOf(p.sync.A, p.dealId).some((l) => l.member?.round === kept && l.member.pc === officeId);
      await until('the office to work the kept round', inKept, 20000);
      stop.abort(new Error('The caller went away'));
      expect(await office).toMatchObject({ ok: false, error: { reason: 'stopped' } });
      const summary = await laptop;
      expect(summary.ok && summary.value.itemsInRound).toBe(ITEMS);
      await allEnded(p);
      const log = logOf(p.sync.B, p.dealId);
      expect(log.filter((l) => l.left?.round === kept && l.left.pc === officeId)).toHaveLength(1);
      expect(log.filter((l) => l.abandoned?.round === kept)).toEqual([]);
      expect(roundsOf(p.sync.B, p.dealId).get(kept)?.end?.kind).toBe('done');
    } finally { await p.close(); }
  }, 90000);
