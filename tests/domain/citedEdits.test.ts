import { expect, it } from 'vitest';
import { carryCites } from '../../src/domain/citedEdits';
import { type Cited, plainCited } from '../../src/domain/citedValue';

const stored: Cited = ['A', { cite: 1, before: ' ' }, { cite: 1, before: '\t' }, ' B'];

it('carries duplicates on a spacing-only response', () => {
  const edited = carryCites(stored, '  A\tB  ');
  expect(plainCited(edited)).toBe('  A\tB  ');
  expect(edited).toEqual(['  A', { cite: 1, before: ' ' }, { cite: 1, before: '\t' }, '\tB  ']);
});

it('does not carry on changed response words', () => {
  expect(carryCites(stored, 'A C')).toBeUndefined();
});

it('does not treat newly typed bracket syntax as attached evidence', () => {
  expect(carryCites(stored, 'A [^1] B')).toBeUndefined();
});

it('maps points within words and in the leading gap without consuming typed whitespace', () => {
  const edited = carryCites([' ', { cite: 1 }, 'Al', { cite: 2 }, 'pha Beta'], '  Alpha\tBeta');
  expect(edited).toEqual([{ cite: 1 }, '  Alpha', { cite: 2 }, '\tBeta']);
});

it('keeps each citation across 2,000 response respaces', () => {
  for (let index = 0; index < 2_000; index++) {
    const first = `Answer ${index} one.`;
    const second = 'Answer two';
    const primary = { cite: 1, before: ' ' };
    const secondary = { cite: 2, before: '\t' };
    const original: Cited = [first, primary, ' ' + second, secondary, ' end.'];
    const changed = `Answer ${index}   one.\nAnswer two   end.`;
    expect(carryCites(original, changed)).toEqual([
      `Answer ${index}   one.`, primary, '\nAnswer two', secondary, '   end.',
    ]);
  }
});

it.each([undefined, null])('projects an absent raw response (%s) as empty', (response) => {
  expect(plainCited(response)).toBe('');
});
