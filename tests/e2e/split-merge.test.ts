// @vitest-environment node
// Two PCs that each opened a first pass while out of sync: what a batch still out on the PC whose round is merged away
// comes to counts in the round it was merged into (#795). End to end on the real backend, as in split.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import {
  pair, aiOf, roots, checks, looked, logOf, roundsOf, allEnded, until, numOf, turns, rowsOf as rows, FAST, type Pair,
} from './splitKit';
import { itemsIn, val } from '../backend/reviewKit';
import { noted } from '../../src/ports/errorNotes';

afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const ITEMS = 400;
const LAPSE = 4000;
/** the item the office raises a finding on, in its first block; the laptop passes it */
const FOUND = 3;
/** a call of the standard model that settles item 3 (not one that only names it, such as a look or a search) */
const checksFound = (c: { model: string; prompt: string }) => c.model === 'standard'
  && itemsIn(c as Parameters<typeof itemsIn>[0]).some((it) => numOf(it.text) === FOUND);
/** a call of the standard model on any items */
const settles = (c: { model: string; prompt: string }) => c.model === 'standard'
  && itemsIn(c as Parameters<typeof itemsIn>[0]).length > 0;

type Release = 'merged' | 'done' | 'long' | 'later' | 'recheck' | 'closed' | 'slept' | 'woke';
interface SplitSetup {
  merging: boolean;
  failed: boolean;
  /** How far the office clock has jumped, as after a sleep. */
  asleep: number;
}
/**
 * The laptop opens its round first, so the office's round is the one merged away. The office's first block waits
 * until the office has written the merge (`merged`), or until the kept round has ended too (`done`) and then: more
 * than a lapse has passed with the office awake (`long`), a later check has run (`later`), the office has closed
 * (`closed`), or the office has slept (`slept`). In `woke`, the office sleeps before taking its batch, then waits
 * for the kept round to end. The held call is the standard model's settling of item 3, which the fast agent flagged on
 * the office and which the laptop has passed: it raises a finding (#1553: the standard model comes only after every
 * look of a round is in, so the laptop's standard calls wait for the merge, to keep the kept round open until then).
 */
async function mergeWhileOut(release: Release) {
  const setup: SplitSetup = { merging: false, failed: false, asleep: 0 };
  let wakeWhenPlanned: (() => boolean) | undefined;
  let officeTime = Date.now();
  const p = await pair({
    items: ITEMS,
    nowA: () => {
      if (release !== 'woke') return Date.now() + setup.asleep;
      if (wakeWhenPlanned?.()) {
        setup.asleep = 3 * LAPSE;
        wakeWhenPlanned = undefined;
      }
      // Distinguish the heartbeat and the batch timestamp even if both read the clock in the same millisecond.
      officeTime = Math.max(officeTime + 1, Date.now() + setup.asleep);
      return officeTime;
    },
    timing: { lapse: LAPSE },                              // a busy machine's pauses are not taken for a sleep (#131)
    scriptA: {
      delay: 20,
      finding: (n) => n === FOUND,
      hold: (c) => (setup.merging && checksFound(c) ? held() : undefined),
    },
    // the laptop's standard model waits for the merge: the laptop passes every item at its look, but its round ends
    // only after the sample, so the office's round is merged away while the kept round is still open
    scriptB: { delay: 5, hold: (c) => (settles(c) ? mergedWait() : undefined) },
  });
  const aId = p.A.backend.installId;
  const mergedWait = () => until('the office to merge its round away', mergedOrFailed, 60000);
  if (release === 'woke') {
    wakeWhenPlanned = () => setup.merging && logOf(p.sync.A, p.dealId).some((line) => line.plan && line.pc === aId);
  }
  const mergedByOffice = () => logOf(p.sync.A, p.dealId).some((l) => l.merged && l.pc === aId);
  const mergedOrFailed = () => setup.failed || mergedByOffice();
  const keptDone = () => {
    p.net.now();
    return [...roundsOf(p.sync.A, p.dealId).values()].some((r) => r.end?.kind === 'done');
  };
  const laterDone = () => {
    p.net.now();
    return [...roundsOf(p.sync.A, p.dealId).values()].some((r) => r.def.kind !== 'first' && r.end?.kind === 'done');
  };
  const held = async () => {
    await until('the office to merge its round away', mergedOrFailed, 30000);
    if (setup.failed) return;
    if (release !== 'merged') await until('the kept round to end', keptDone, 60000);
    if (release === 'long') await new Promise((r) => setTimeout(r, LAPSE + 1000));
    if (release === 'later' || release === 'recheck') await until('the later check to end', laterDone, 60000);
    if (release === 'closed') await p.A.backend.close();
    if (release === 'woke' || release === 'slept') {
      // Let the office's watcher observe the end before the call returns and consults the heartbeat.
      await new Promise((r) => setTimeout(r, 20 * FAST.watch!));
    }
    if (release === 'slept') setup.asleep = 3 * LAPSE;
  };
  const [a, b] = await startSplitRounds(p, release, setup);
  // a later check of everything, or of the flagged item alone (#1739)
  const laterInput = release === 'recheck' ? { dealId: p.dealId, items: [`c${FOUND}`] } : { dealId: p.dealId };
  const later = release === 'later' || release === 'recheck'
    ? until('the kept round to end', keptDone, 60000).then(() => p.B.backend.ai.checkAll!(laterInput))
    : undefined;
  return { p, both: Promise.all([a, b, later]) };
}
async function startSplitRounds(p: Pair, release: Release, setup: SplitSetup) {
  type FirstPass = ReturnType<ReturnType<typeof aiOf>['firstPass']>;
  let office: FirstPass | undefined;
  let laptop: FirstPass | undefined;
  try {
    p.net.pause('both');
    laptop = aiOf(p.B).firstPass(p.dealId);
    void laptop.catch((error) => noted(error, 'a failure this test lets happen'));
    await until('the laptop to open its round', () => logOf(p.sync.B, p.dealId).some((line) => line.plan));
    await until('the laptop to pass item 3', () => looked(p.svcB).some((items) => items.includes(FOUND)));
    setup.merging = true;
    office = aiOf(p.A).firstPass(p.dealId);
    void office.catch((error) => noted(error, 'a failure this test lets happen'));
    // The standard model settles item 3 once every look of the office's round is in (#1553).
    const officeSettlesItem3 = () =>
      checks(p.svcA).some(([model, items]) => model === 'standard' && items.includes(FOUND));
    await until('the office to send item 3', officeSettlesItem3, 20000, () => turns(p.svcA).length);
    if (release === 'woke') expect(setup.asleep).toBe(3 * LAPSE);
    p.net.resume();
    return [office, laptop] as const;
  } catch (error) {
    // Release the scripted holds so the passes can drain even though setup never resumed sync.
    setup.failed = true;
    await Promise.allSettled([p.close()]);
    await Promise.allSettled([office, laptop]);
    throw error;
  }
}

/** both PCs show the same rows once synced, and `ok` holds of them */
async function settled(p: Pair, ok: (rows: string[]) => boolean) {
  await until('both PCs to show the same rows', async () => {
    p.net.now();
    await p.A.backend.repo.sync!();
    await p.B.backend.repo.sync!();
    const ra = await rows(p.A, p.dealId);
    return ra.join() === (await rows(p.B, p.dealId)).join() && ok(ra);
  }, 20000).catch((error) => noted(error, 'a failure this test lets happen'));
  const ra = await rows(p.A, p.dealId);
  expect(ra.length).toBe(ITEMS);
  expect(await rows(p.B, p.dealId)).toEqual(ra);
  return ra;
}
const isFound = (r: string) => r.startsWith(`c${FOUND}:finding:`);

describe('a batch still out when its round is merged away (#795)', () => {
  const whenOf = {
    merged: 'while the kept round runs', done: 'after the kept round has ended', long: 'a lapse after that',
    woke: 'after the kept round has ended when the office woke before taking the batch (#823)',
  };
  for (const release of ['merged', 'done', 'long', 'woke'] as const) {
    const when = whenOf[release];
    it(`its finding counts, ${when}, on both PCs`, async () => {
      const { p, both } = await mergeWhileOut(release);
      try {
        await both;
        await allEnded(p, 60000);
        const ends = [...roundsOf(p.sync.A, p.dealId).values()].map((r) => r.end?.kind).sort();
        expect(ends).toEqual(['done', 'merged']);
        const ra = await settled(p, (all) => all.some(isFound));
        expect(ra.find((r) => r.startsWith(`c${FOUND}:`))).toMatch(new RegExp(`^c${FOUND}:finding:f_`));
        const found = val(await p.A.backend.repo.list('finding', p.dealId));
        expect(found.map((l) => (l.envelope.data as { itemId?: string }).itemId)).toEqual([`c${FOUND}`]);
      } finally { await p.close(); }
    }, 120000);
  }

  const laterNames = { later: 'a later check', recheck: 'a recheck of the item' };
  for (const release of ['later', 'recheck'] as const) {
    const title = `once ${laterNames[release]} has run, a held batch does not replace its results`;
    it(title, async () => {
      const { p, both } = await mergeWhileOut(release);
      try {
        await both;
        await allEnded(p, 60000);
        const ra = await settled(p, () => true);
        expect(ra.find((r) => r.startsWith(`c${FOUND}:`))).toBe(`c${FOUND}:satisfied`);   // as the later check left it
      } finally { await p.close(); }
    }, 120000);
  }

  for (const release of ['closed', 'slept'] as const) it(`once the PC has ${release}, it is not written`, async () => {
    const { p, both } = await mergeWhileOut(release);
    try {
      await Promise.allSettled([both]);
      await until('every round to end', () => {
        p.net.now();
        return [...roundsOf(p.sync.A, p.dealId).values()].every((r) => r.end);
      }, 60000);
      // The office's passes were written as its looks came in, before its round was merged away (#1553). What was
      // still out then, the standard model's settling of the flagged item 3 and of the sample, is not written after.
      const aId = p.A.backend.installId;
      const office = logOf(p.sync.A, p.dealId).filter((l) => l.pc === aId);
      const mergedAt = office.findIndex((l) => l.merged);
      expect(mergedAt, 'the office merged its round away').toBeGreaterThanOrEqual(0);
      expect(office.slice(mergedAt).filter((l) => l.item || l.sample)).toEqual([]);
      expect(office.filter((l) => l.item === `c${FOUND}`)).toEqual([]);
    } finally { await p.close(); }
  }, 120000);
});
