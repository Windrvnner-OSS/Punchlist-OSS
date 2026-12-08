import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/control', async (original) => {
  const real = await original<typeof import('../../src/control')>();
  return { ...real, control: { ...real.control, limits: { ...real.control.limits, deepOfferPercent: 40 } } };
});

describe('the offer of a check of everything follows the control file', () => {
  it('uses the percent set there when none is given', async () => {
    const { deeper } = await import('../../src/backend/ai');
    const sample = (overturned: number) => ({ size: 5, overturned });
    const quick = (n: number) => ({ mode: 'quick' as const, items: 40, findings: 0, sample: sample(n) });
    expect(deeper(quick(2))).toBeNull();
    expect(deeper(quick(3))).toEqual({ size: 5, overturned: 3 });
  });
});
