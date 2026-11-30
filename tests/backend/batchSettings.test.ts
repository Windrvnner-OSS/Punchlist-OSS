// @vitest-environment node
// Editing the control file's batch limits changes how much one model call holds, and how many run at once.
// Tested at deal scale: a 2,400-item checklist.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setup, Mem, val, type Call } from './reviewKit';

const setting = vi.hoisted(() => ({ checklistBatch: 120, sameBatch: 3000, sameAtOnce: 4 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get checklistBatch() { return setting.checklistBatch; },
    get sameBatch() { return setting.sameBatch; },
    get sameAtOnce() { return setting.sameAtOnce; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});
afterEach(() => Object.assign(setting, { checklistBatch: 120, sameBatch: 3000, sameAtOnce: 4 }));

const items = (n: number) => Array.from({ length: n }, (_, i) => `Item ${i + 1} is in place`);
const kit = (script: (c: Call) => unknown) => setup(script, {}, { shared: new Mem(), installId: 'pc' });

describe('the size of a call that brings in a checklist', () => {
  it.each([60, 120, 200])('rewords 2,400 items %i at a time, as limits.checklistBatch says', async (batch) => {
    setting.checklistBatch = batch;
    const reworded: number[] = [];
    const s = kit((c) => {
      if (!c.prompt.includes('Propose new wording')) return {};
      reworded.push(c.prompt.split('\n').filter((l) => /^\d+: /.test(l)).length);
      return { items: [] };
    });
    val(await s.ai.reword!({ items: items(2400) }));
    expect(Math.max(...reworded)).toBeLessThanOrEqual(batch);
    expect(reworded.reduce((a, b) => a + b, 0)).toBe(2400);
    expect(reworded).toHaveLength(Math.ceil(2400 / batch));
  });
});

describe('the duplicate check', () => {
  const asked = (c: Call) => c.prompt.includes('ask for exactly the same thing');
  it.each([500, 1000])('asks 2,400 items %i at a time, as limits.sameBatch says', async (batch) => {
    setting.sameBatch = batch;
    let calls = 0;
    const s = kit((c) => { if (asked(c)) calls++; return { pairs: [] }; });
    val(await s.ai.sameMeaning!({ items: items(2400), against: [] }));
    expect(calls).toBe(Math.ceil(2400 / batch));
  });
  it.each([1, 2, 6])('asks %i parts at the same time, as limits.sameAtOnce says', async (atOnce) => {
    setting.sameBatch = 200;
    setting.sameAtOnce = atOnce;
    const s = kit(() => ({ pairs: [] }));
    const inner = s.svc.complete.bind(s.svc);
    let inFlight = 0;
    let most = 0;
    s.svc.complete = async (input) => {
      if (!input.prompt.includes('ask for exactly the same thing')) return inner(input);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return inner(input);
    };
    val(await s.ai.sameMeaning!({ items: items(2400), against: [] }));
    expect(most).toBe(atOnce);
  });
});
