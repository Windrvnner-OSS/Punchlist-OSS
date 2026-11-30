// @vitest-environment node
import { expect, it } from 'vitest';
import { pickNames } from '../../src/app/dealUi';
import { slashCommands } from '../../src/app/slashCommands';
import { qaListed } from '../../src/app/state';
import { findQuestions } from '../../src/domain/suggest';

const questions = Array.from({ length: 2500 }, (_, index) => ({
  n: index + 1,
  text: index % 50 === 0 ? `Provide the location of site ${index}` : `Provide the offtake contract ${index}`,
}));

it('the question finder matches word starts across 2,500 questions', () => {
  expect(findQuestions('contrac', questions)).toHaveLength(2450);
  expect(findQuestions('ontract', questions)).toEqual([]);
  expect(findQuestions('cat', questions)).toEqual([]);
  expect(findQuestions(' - ', questions)).toEqual([]);
  expect(findQuestions('  ', questions)).toHaveLength(2500);
  expect(findQuestions('loc site 100', questions).map(({ n }) => n)).toEqual([101, 1001]);
  expect(findQuestions('20', questions)[0].n).toBe(20);
  expect(findQuestions('12 contrac', questions).map(({ n }) => n)).toContain(12);
});

it('the list picker matches word starts, so "cat" does not find "location"', () => {
  const names = [{ name: 'Location list' }, { name: 'Cat bond list' }];
  expect(pickNames(names, 'cat', '').shown.map(({ name }) => name)).toEqual(['Cat bond list']);
  expect(pickNames(names, 'loc li', '').shown.map(({ name }) => name)).toEqual(['Location list']);
});

it('the slash menu matches word starts of a command', () => {
  const scope = { kind: 'deal' as const, dealId: 'd1', conv: 'c1' };
  expect(slashCommands(scope, '/quest')?.map(({ id }) => id)).toEqual(['logQuestion']);
  expect(slashCommands(scope, '/ew')).toEqual([]);
});

it('the Q&A filter text matches word starts in 2,500 questions', () => {
  const state = { conflicts: {}, deals: {}, prefs: {} } as unknown as Parameters<typeof qaListed>[0];
  const rows = questions.map((q) => ({ ...q, response: '', askedBy: 'Lender', workstream: '' }));
  const listed = (text: string) => rows.filter((row) => qaListed(state, row as never, {
    status: 'all', workstream: '', text,
  })).length;
  expect(listed('contrac')).toBe(2450);
  expect(listed('ontract')).toBe(0);
  expect(listed('lend')).toBe(2500);
  expect(listed('-')).toBe(0);
});
