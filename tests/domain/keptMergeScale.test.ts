import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { mergeKept } from '../../src/domain/keptMerge';
import { scaleQuestionText } from '../fixtures/qaScale';
import { LOG_HEAD as HEAD, after, table } from './keptMergeTables';

vi.setConfig(processDeadlines('testTimeout'));

// In the reordered log fixture, the current response wins every row changed on both sides.
function mergedResponseAt(number: number): string {
  if (number % 8 === 0) return `Current response for ${number}`;
  return number % 3 === 0 ? `Kept response for ${number}` : '';
}

it('keeps and reports 100 conflicting responses among 2,400 reordered questions', () => {
  const total = 2_400;
  const base = [HEAD, ...Array.from({ length: total }, (_, index) =>
    [String(index + 1), scaleQuestionText(index), '', ''])];
  const kept = base.map((row) => [...row]);
  const log = base.map((row) => [...row]);
  for (let number = 3; number <= total; number += 3) kept[number][2] = `Kept response for ${number}`;
  for (let number = 8; number <= total; number += 8) log[number][2] = `Current response for ${number}`;
  const reversed = [HEAD, ...log.slice(1).reverse()];
  const merged = mergeKept(table(base), table(kept), table(reversed), 'Question', undefined, undefined, 'No.');
  expect(merged).toMatchObject({ cells: 700, added: 0, left: 0, ask: [] });
  // Each 24th question has two edits. The reversed log starts with number 2,400 at table index zero.
  expect(merged.clashes.slice().sort((first, second) => first - second))
    .toEqual(Array.from({ length: 100 }, (_, index) => index * 24));

  const applied = after(reversed, merged.steps);
  expect(applied).toHaveLength(total + 1);
  const responses = new Map(applied.slice(1).map(([, text, response]) => [text, response]));
  expect(responses.size).toBe(total);
  for (let number = 1; number <= total; number++) {
    const text = base[number][1];
    expect(responses.get(text), text).toBe(mergedResponseAt(number));
  }
  for (let number = 24; number <= total; number += 24) {
    expect(kept[number][2], base[number][1]).toBe(`Kept response for ${number}`);
  }
});
