import { describe, expect, it } from 'vitest';
import { isDayText } from '../../src/domain/dateTime';

describe('isDayText', () => {
  it('accepts a whole day written year-month-day', () => {
    expect(isDayText('2026-04-05')).toBe(true);
  });

  it('refuses text that is not exactly that form', () => {
    for (const text of ['', '2026-4-5', '2026-04-05T10:00', ' 2026-04-05', 'Apr 5, 2026']) {
      expect(isDayText(text)).toBe(false);
    }
  });
});
