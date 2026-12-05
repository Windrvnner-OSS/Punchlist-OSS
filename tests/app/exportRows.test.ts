import { expect, it } from 'vitest';
import { findingsToExport, questionsToExport } from '../../src/app/exportRows';
import { dealQuestions, findingListed, initialState, listedFindings, qaListed } from '../../src/app/state';
import type { Finding, Question } from '../../src/domain/model';

const dealId = 'deal';
const senders = ['Lénder A', 'LenderA', 'B', 'C', 'D', 'E'];
const rows = Array.from({ length: 2376 }, (_, index) => ({
  id: `q_${index}`, dealId, n: index + 1, askedBy: senders[index % senders.length],
  workstream: index % 2 ? 'Tax' : 'Legal', status: index % 3 ? 'open' : 'answered',
  text: index % 5 ? 'Facility agreement' : 'Lease agreement', response: '',
} as Question));

it('exports the ordered questions selected by the list, including questions with two versions', () => {
  const state = initialState();
  state.questions = Object.fromEntries(rows.map((row) => [row.id, row]));
  for (const row of rows.slice(0, 101)) {
    state.conflicts[row.id] = {
      id: row.id, dealId, kind: 'question', versions: [{ data: { ...row, status: 'closed' } }],
    } as typeof state.conflicts[string];
  }
  for (const filter of [
    {}, { status: 'closed' }, { status: 'versions' }, { status: 'changed' }, { workstream: 'legal' },
    { text: 'fac' }, { status: 'versions', workstream: 'legal', text: 'fac' },
  ] as const) {
    const listFilter = { status: 'all', text: '', workstream: '', ...filter } as const;
    const expected = dealQuestions(state, dealId).filter((row) => qaListed(state, row, listFilter));
    expect(questionsToExport(state, dealId, filter)).toEqual(expected);
  }
  expect(questionsToExport(state, dealId, {})).toEqual(rows);
  expect(questionsToExport(state, dealId, { from: 'LENDER A' }))
    .toEqual(rows.filter((row) => row.askedBy === 'Lénder A'));
  expect(questionsToExport(state, dealId, { from: 'lendera' }))
    .toEqual(rows.filter((row) => row.askedBy === 'LenderA'));
});

it('exports findings in list order without hiding conflicts under a different status or review filter', () => {
  const state = initialState();
  const findings = rows.slice(0, 202).map((row, index) => ({
    id: row.id, dealId, title: row.text, workstream: row.workstream, raisedAt: String(index),
    status: index % 2 ? 'closed' : 'open', updated: index % 4 === 0,
    reviewed: index % 3 ? undefined : { by: 'Reviewer', at: '2026-12-05' },
  } as Finding));
  state.findings = Object.fromEntries(findings.map((row) => [row.id, row]));
  for (const row of findings.slice(0, 101)) {
    state.conflicts[row.id] = { id: row.id, dealId, kind: 'finding', versions: [] };
  }
  for (const filter of [
    {}, { status: 'closed' }, { status: 'reassess' }, { workstream: 'Tax' },
    { reviewed: 'yes' }, { reviewed: 'no' }, { status: 'closed', workstream: 'Tax', reviewed: 'yes' },
  ] as const) {
    const listFilter = { status: 'all', workstream: '', reviewed: '', ...filter } as const;
    const expected = listedFindings(state, dealId).filter((row) => findingListed(state, row, listFilter));
    expect(findingsToExport(state, dealId, filter)).toEqual(expected);
    expect(expected.length).toBeGreaterThanOrEqual(101);
  }
});
