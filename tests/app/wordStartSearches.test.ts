// @vitest-environment node
import { expect, it } from 'vitest';
import { qaListed } from '../../src/app/state';

const questions = Array.from({ length: 2500 }, (_, index) => ({
  n: index + 1,
  text: index % 50 === 0 ? `Provide the location of site ${index}` : `Provide the offtake contract ${index}`,
}));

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
