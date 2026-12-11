import { expect, it } from 'vitest';
import { meaningWindows } from '../../src/backend/meaningChunks';

it('keeps every overlapping window and partial tail from a long stream', () => {
  const length = 2_376;
  const line = (index: number) => `Construction draw ${index + 1} reconciled against the certified schedule.`;
  let read = 0;
  function* lines() {
    for (; read < length; read++) yield `${line(read)}\r`;
  }

  const windows = meaningWindows(lines())[Symbol.iterator]();
  expect(read).toBe(0);
  expect(windows.next()).toEqual({ done: false, value: [line(0), line(1), line(2)].join(' ') });
  expect(read).toBe(2);
  for (let start = 2; start < length - 2; start += 2) {
    expect(windows.next()).toEqual({ done: false, value: [line(start), line(start + 1), line(start + 2)].join(' ') });
  }
  expect(windows.next()).toEqual({ done: false, value: [line(2374), line(2375)].join(' ') });
  expect(windows.next().done).toBe(true);
  expect(read).toBe(length);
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
