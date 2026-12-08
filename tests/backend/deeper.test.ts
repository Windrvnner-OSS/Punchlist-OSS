import { describe, expect, it } from 'vitest';
import { deeper } from '../../src/backend/ai';
import { control } from '../../src/control';

const quick = (size: number, overturned: number) => ({
  mode: 'quick' as const, items: 40, findings: 0, sample: { size, overturned },
});

describe('when a check of everything by the standard model is offered', () => {
  it('shows the shipped share as 20 percent', () => {
    expect(control.limits.deepOfferPercent).toBe(20);
  });
  it('offers it when more than that share of the sample was overturned', () => {
    expect(deeper(quick(5, 1))).toBeNull();
    expect(deeper(quick(5, 2))).toEqual({ size: 5, overturned: 2 });
    expect(deeper(quick(4, 1))).toEqual({ size: 4, overturned: 1 });
  });
  it('follows the percent it is given', () => {
    expect(deeper(quick(5, 1), 10)).toEqual({ size: 5, overturned: 1 });
    expect(deeper(quick(5, 2), 40)).toBeNull();
    expect(deeper(quick(5, 3), 40)).toEqual({ size: 5, overturned: 3 });
  });
  it('never offers it for an empty sample, or after a check that was not a quick one', () => {
    expect(deeper(quick(0, 0))).toBeNull();
    expect(deeper({ ...quick(5, 5), mode: 'deep' })).toBeNull();
    expect(deeper(undefined)).toBeNull();
  });
});
