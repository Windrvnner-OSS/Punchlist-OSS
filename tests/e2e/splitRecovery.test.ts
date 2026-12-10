// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../deadlines';
import { aiOf, allEnded, checks, logOf, pair, roots, roundsOf, until } from './splitKit';

const SAMPLE = { percent: control.limits.samplePercent, least: control.limits.sampleLeast };

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

it('13. a ghost round with changed documents is abandoned and only an explicit first pass starts', async () => {
  const p = await pair({ items: 8, one: true });
  try {
    // a PC that crashed long ago left a check round open, over documents that are not the ones there now
    const ghost = { v: 1, at: '2026-11-01T09:00:00.000Z', pc: 'ghost' };
    const plan = {
      id: 'r_00000000000000000000000000_ghost', kind: 'quick', by: 'ghost', label: 'Old laptop', docs: 'x',
      docList: ['doc_gone'], codeBase: 0, sample: SAMPLE, block: 10,
      pieces: [{ key: 'item:c1', text: 'x', reason: 'settled', stage: 'glance' }],
    };
    const member = { round: plan.id, pc: 'ghost', label: 'Old laptop', epoch: 1, ok: true };
    const lines = [{ ...ghost, n: 1, plan }, { ...ghost, n: 2, member }];
    const journal = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
    fs.writeFileSync(`${p.sync.A}/checks-ghost-${p.dealId}.jsonl`, journal);
    // The open PCs give a newly observed round a lapse before writing it off.
    await until('the ghost round to be written off', () => {
      p.net.now();
      return roundsOf(p.sync.A, p.dealId).get(plan.id)?.end?.kind === 'abandoned';
    }, 10_000);
    await allEnded(p);
    for (const folder of [p.sync.A, p.sync.B]) {
      expect([...roundsOf(folder, p.dealId).keys()]).toEqual([plan.id]);
    }
    resultValue(await aiOf(p.A).firstPass(p.dealId));
    await allEnded(p);
    for (const folder of [p.sync.A, p.sync.B]) {
      const fresh = [...roundsOf(folder, p.dealId).values()].filter((r) => r.def.id !== plan.id);
      expect(fresh.map((r) => [r.def.kind, r.end?.kind])).toEqual([['first', 'done']]);
    }
  } finally { await p.close(); }
}, processTimeout);

it('6. sync paused through the lapse stops the laptop and reports the outcome when it reconnects', async () => {
  const p = await pair({ items: 100, scriptA: { delay: 150 }, scriptB: { delay: 150 } });
  try {
    resultValue(await aiOf(p.A).firstPass(p.dealId));
    await allEnded(p);
    const before = checks(p.svcB).length;
    // Ensure the laptop has work in this round, even on a busy machine (#131).
    const laptopWorking = () => checks(p.svcB).length > before;
    p.svcA.set({
      delay: 150,
      hold: () => laptopWorking() ? undefined : until('the laptop to take part', laptopWorking, 30_000),
    });
    const a = p.A.backend.ai.checkAll!({ dealId: p.dealId, deep: true });
    await until('the check to reach the laptop', () => logOf(p.sync.B, p.dealId).some((l) => l.plan?.kind === 'deep'));
    const b = p.B.backend.ai.checkAll!({ dealId: p.dealId, deep: true });
    await until('the laptop to have done part of the check', laptopWorking);
    p.touch.B = false;
    p.net.pause('both');
    const stopped = await b;
    expect(!stopped.ok && stopped.error.message).toBe(
      'This PC is not syncing with the Punchlist folder, so it has stopped its part of the check. '
      + 'You will be told how the check ended once syncing resumes.',
    );
    const laptopId = p.B.backend.installId;
    const laptopClaims = () => logOf(p.sync.B, p.dealId)
      .filter((line) => line.claim?.pc === laptopId).map((line) => line.n);
    const claimsAtStop = laptopClaims();
    // Calls already delivered to the model are counted here even if their replies are still in flight.
    const requestsAtStop = p.svcB.calls.slice();
    const officeResult = resultValue(await a);
    expect(p.touch.B).toBe(false);
    expect(laptopClaims()).toEqual(claimsAtStop);
    expect(p.svcB.calls).toEqual(requestsAtStop);
    p.touch.B = true;
    p.net.resume();
    await allEnded(p);
    const ra = officeResult;
    expect(ra.unchecked).toEqual({ items: 0, findings: 0 });
    // told once
    const told = resultValue(await p.B.backend.ai.checked!(p.dealId));
    expect(told.ended?.summary).toMatchObject({ itemsInRound: 100 });
    expect(resultValue(await p.B.backend.ai.checked!(p.dealId)).ended).toBeUndefined();
  } finally { await p.close(); }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
