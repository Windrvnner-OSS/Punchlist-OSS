import { expect, it } from 'vitest';
import { control } from '../../src/control';
import { memoColors } from '../../src/domain/memoColors';

it('uses distinct print colors and confines a changed risk color to the rating', () => {
  const standard = memoColors();
  expect(new Set(Object.values(standard)).size).toBe(6);
  for (const color of Object.values(standard)) expect(color).toMatch(/^#[\da-f]{6}$/);
  const changed = memoColors({ ...control.colors, red: '#1f5fbf' });
  expect(changed.high).not.toBe(standard.high);
  expect({ ...changed, high: standard.high }).toEqual(standard);
});
