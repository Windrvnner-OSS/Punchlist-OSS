import { expect, it } from 'vitest';
import { meaningWindows } from '../../src/backend/meaningChunks';

it('keeps the final overlapping window from a stream', () => {
  function* lines() {
    yield* ['a', 'b', 'c', 'd', 'e'];
  }

  expect([...meaningWindows(lines())]).toEqual(['a b c', 'c d e', 'e']);
});

it('keeps units separate and skips blank windows', () => {
  const pages = [['first\r', 'page\r'], ['second\r'], ['', ' ', '\r']];
  expect(pages.flatMap((lines) => [...meaningWindows(lines)])).toEqual(['first page', 'second']);
});

it('preserves source spacing inside a nonblank passage', () => {
  expect([...meaningWindows(['  Net debt  \r', '', 'less   cash'])]).toEqual([
    '  Net debt    less   cash',
    'less   cash',
  ]);
});
