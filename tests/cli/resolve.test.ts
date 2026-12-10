// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { expect, test } from 'vitest';
import { indexRows, resolveWords, type TypedRow } from '../../src/cli/resolve';

const rows: TypedRow[] = [
  { name: 'questions', aliases: ['question'], entries: ['ListQuestions', 'GetQuestion'] },
  { name: 'add questions', aliases: ['add question'], entries: ['CreateQuestion'] },
  { name: 'delete deals', aliases: ['delete deal'], entries: ['DeleteDeal'] },
  { name: 'deals', aliases: ['deal'], entries: ['ListDeals', 'GetDeal'] },
  { name: 'enable items', aliases: [], entries: ['SetItemsOff'], flags: { 'enable items': '--on' } },
  { name: 'status', aliases: [], entries: ['Status'] },
];
const index = indexRows(rows);
const resolved = (...words: string[]) => {
  const result = resolveWords(index, words);
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
};

test('singular and plural name the same row', () => {
  expect(resolved('question').row).toBe(resolved('questions').row);
});

test('a bare noun lists and leaves its id as the rest', () => {
  expect(resolved('questions', '12')).toMatchObject({ row: { name: 'questions' }, rest: ['12'] });
});

test('a verb and a noun resolve to the two-word row, with the rest after it', () => {
  expect(resolved('delete', 'deals', '3')).toMatchObject({ row: { name: 'delete deals' }, rest: ['3'] });
});

test('a spelling that presets a flag gives that flag', () => {
  expect(resolved('enable', 'items').preset).toEqual({ on: 'true' });
  expect(resolved('questions').preset).toEqual({});
});

test('an unknown word is refused and points to the help', () => {
  const result = resolveWords(index, ['qestions']);
  expect(result).toMatchObject({
    ok: false, error: { kind: 'notFound', message: expect.stringContaining('qestions') },
  });
  expect(JSON.stringify(result)).toContain('--help');
});

test('two rows claiming one typed name fail when the index is built', () => {
  const clash = [...rows, { name: 'tasks', aliases: ['question'], entries: ['X'] }];
  expect(() => indexRows(clash)).toThrow(/question/);
});

test('a name over two words fails when the index is built', () => {
  expect(() => indexRows([{ name: 'a b c', aliases: [], entries: ['X'] }])).toThrow(/two words/);
});
