// @vitest-environment node
import { expect, it } from 'vitest';
import { qaListed } from '../../src/app/state';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';

const textBuilders = [
  (ref: string) => `Confirm the résumé clause in the offtake contract for ${ref}`,
  (ref: string) => `Supply the Lock Up waiver for ${ref}`,
  (ref: string) => `Confirm the Lock-up ratio for ${ref}`,
  (ref: string) => `Does the Lock  Up ratio apply to ${ref}?`,
  (ref: string) => `Confirm the O&M milestone for ${ref}`,
  (ref: string) => `Does the O ＆ M budget include ${ref}?`,
  (ref: string) => `Provide the location of the battery at ${ref}`,
  (ref: string) => `Provide the Cat bond schedule for ${ref}`,
  (ref: string) => `Provide the Power Purchase Agreement for ${ref}`,
  (ref: string) => `Does the power sale and then purchase include ${ref}?`,
];
const scopes = [
  'the consent package', 'the construction facility', 'the holdco refinancing', 'the reserve release',
  'the first operating year', 'the year-end accounts', 'the original financing', 'the portfolio sale',
  'the completion certificate', 'the project bond', 'the draft disclosure letter', 'the last amendment',
  'the amended operating budget', 'the hedging confirmation', 'the guarantee release', 'the insurance renewal',
  'the interconnection filing', 'the remediation plan', 'project handover', 'the settlement', 'commissioning',
];
const questions = Array.from({ length: 2500 }, (_, index) => ({
  n: index + 1,
  text: textBuilders[index % 10](
    `${PORTFOLIO_ASSETS[Math.floor(index / 10) % PORTFOLIO_ASSETS.length]} under ${scopes[Math.floor(index / 120)]}`,
  ),
}));
const cases: [string, number[]][] = [
  ['resume', [1]], ['lock up', [2]], ['lock-up', [3]], ['lock  up', [4]],
  ['o&m', [5]], ['cat', [8]], ['power purchase', [9]], ['purchase power', []], [' - ', []],
];
const resultNumbers = (positions: number[]) => questions.filter(({ n }) => positions.includes((n - 1) % 10 + 1))
  .map(({ n }) => n);

it('the Q&A filter keeps the same matches without joining separate fields across 2,500 questions', () => {
  const state = { conflicts: {}, deals: {}, prefs: { model: null, qaSeen: {} } };
  const rows = questions.map((q) => ({ ...q, response: 'Receipt acknowledged', askedBy: 'Lender', workstream: '' }));
  const listed = (text: string) => rows.filter((row) => qaListed(state, row as never, {
    status: 'all', workstream: '', text,
  })).map(({ n }) => n);
  for (const [query, positions] of cases) expect(listed(query), query).toEqual(resultNumbers(positions));
  expect(listed('  ')).toHaveLength(2500);
  expect(listed('lend')).toHaveLength(2500);
  expect(listed('acknowledged lender')).toEqual([]);
});
