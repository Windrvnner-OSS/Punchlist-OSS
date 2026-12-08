import { describe, expect, it } from 'vitest';
import { evenSample } from '../../src/backend/evenSample';
import { control } from '../../src/control';

const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('a sample spread evenly over a list', () => {
  it('shows the shipped sample as 25 documents', () => {
    expect(control.limits.sameFolderSample).toBe(25);
  });
  it('is the whole list when it is no longer than the sample', () => {
    expect(evenSample(numbers(25), 25)).toEqual(numbers(25));
    expect(evenSample(numbers(3), 25)).toEqual(numbers(3));
    expect(evenSample([], 25)).toEqual([]);
  });
  it('reaches the end of a list a little longer than the sample, not only its first part', () => {
    for (const n of [26, 49, 74, 99, 1000, 10_000]) {
      const got = evenSample(numbers(n), 25);
      expect(got).toHaveLength(25);
      expect(new Set(got).size).toBe(25);
      expect(got[0]).toBe(0);
      expect(got[24]).toBeGreaterThanOrEqual(n - Math.ceil(n / 25));
      expect(got).toEqual([...got].sort((a, b) => a - b));
    }
  });
  it('is the first item for a sample of one', () => {
    expect(evenSample(numbers(9), 1)).toEqual([0]);
  });
  it('picks the same ones from the same list every time', () => {
    expect(evenSample(numbers(74), 25)).toEqual(evenSample(numbers(74), 25));
  });
});
