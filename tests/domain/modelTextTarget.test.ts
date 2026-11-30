// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { MODEL_TEXT_MAX, overTarget, TEXT_MAX } from '../../src/domain/importExport';
import { control, notes, checkControl } from '../../src/control';

describe('the target for model text', () => {
  it('is 90% of the 32,767-character cell, set in the control file', () => {
    expect(control.limits.textShare).toBe(90);
    expect(MODEL_TEXT_MAX).toBe(29_490);
    expect(MODEL_TEXT_MAX).toBeLessThan(TEXT_MAX);
    expect(notes['limits.textShare']).toMatch(/32,767/);
  });
  it('is in range only from 50 to 99 percent', () => {
    const at = (textShare: number) => checkControl({ ...control, limits: { ...control.limits, textShare } });
    expect(at(90)).toEqual([]);
    expect(at(49)).toHaveLength(1);
    expect(at(100)).toHaveLength(1);
  });
  it('says a text, or paragraphs joined as they are saved, is over it only past the target', () => {
    expect(overTarget('x'.repeat(MODEL_TEXT_MAX))).toBe(false);
    expect(overTarget('x'.repeat(MODEL_TEXT_MAX + 1))).toBe(true);
    expect(overTarget(['x'.repeat(20_000), 'y'.repeat(9_488)])).toBe(false);   // 29,488 + the 2-character seam = 29,490
    expect(overTarget(['x'.repeat(20_000), 'y'.repeat(9_489)])).toBe(true);
  });
});
