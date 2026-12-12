import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// A busy reply from the service lowers how many of the check agent's runs go together, and the check still settles
// every item (parallel checks, #1996). The gate itself is tested in modelGate.test.ts.
import { expect, it, vi } from 'vitest';
import { modelGate } from '../../src/backend/modelGate';
import { deal, doc, holdUntil, itemsIn, OK, setup, val } from './reviewKit';

vi.setConfig(processDeadlines('testTimeout'));

const MANY = Array.from({ length: 400 }, (_v, i) => ({ id: `m${i}`, text: `Lock-up point ${i}` }));
const DOCS = { d1: [doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] })] };

it('runs go together up to four, then two once the service says it is busy, and every item is settled', async () => {
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), DOCS, {
    checklist: () => ({ broad: MANY, product: [], sector: [] }),
  });
  let running = 0;
  let started = 0;
  let peakBefore = 0;
  let late = 0;
  let peakLate = 0;
  const answer = s.svc.script;
  s.svc.script = async (input) => {
    const firstTurn = /This is turn 1 of/.test(input.prompt) && input.system?.includes('You are checking a batch');
    if (!firstTurn) return answer(input);
    const mine = ++started;
    running++;
    // The service says it is busy as the eighth run begins. Runs that began before it drain on their own, so the runs
    // that begin after it are counted apart: from the ninth on, no more than two of them are ever together.
    if (mine === 8) modelGate.throttled(0);
    if (mine < 8) peakBefore = Math.max(peakBefore, running);
    if (mine >= 9) peakLate = Math.max(peakLate, ++late);
    // The first run goes before the rest start, so it is not held. The next four are held until all four have begun
    // (counting begun runs, not running ones: a run that is not held can end before a held one looks again, and the
    // hold would then wait out its whole two seconds). Later runs only take a moment.
    if (mine >= 2 && mine <= 5) await holdUntil(() => started >= 5);
    else await new Promise((resolve) => setTimeout(resolve, 3));
    running--;
    if (mine >= 9) late--;
    return answer(input);
  };
  await deal(s.repo);
  expect(val(await s.ai.firstPass('d1')).unsettled).toEqual([]);
  expect(peakBefore).toBe(4);
  expect(modelGate.limit()).toBe(2);
  expect(peakLate).toBeLessThanOrEqual(2);
  expect(peakLate).toBeGreaterThan(0);
  const rows = val(await s.ai.checklist('d1'));
  expect(rows).toHaveLength(MANY.length);
  expect(rows.every(({ result }) => result === 'satisfied')).toBe(true);
});
