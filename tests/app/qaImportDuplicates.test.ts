import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The Q&A importer matches rows by the existing wording and sender lookup.
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { ImportQuestions, lastImport } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { previewImport } from '../../src/app/transfer';
import { QUESTIONS, largeDeal, make } from './dealKit';
import { scaleQuestionText } from '../fixtures/qaScale';

vi.setConfig(processDeadlines('testTimeout'));

/** The row for question `n` as `largeDeal` imported it, or any other asker and number. */
const rowFor = (n: number, askedBy = 'Counsel', as = n) => ({
  n,
  text: scaleQuestionText(as - 1),
  askedBy,
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High' as const,
  response: '',
  respondedBy: '',
  responded: '',
  status: '' as const,
});

describe('repeated rows in a 1,000-row lender import', () => {
  it('reports identical blank senders as a match and keeps a second copy within the same file', async () => {
    const made = make();
    const { store } = made;
    const dealId = await largeDeal(made);
    const original = Array.from({ length: 999 }, (_, index) => rowFor(QUESTIONS + index + 1, ''));
    expectOk(await store.dispatch(ImportQuestions, { dealId, rows: original }));

    const rows = [...original.map((row, index) => ({ ...row, response: index < 125 ? 'Sent.' : '' })),
      original[0]];
    const result = previewImport(store, dealId, rows);
    if (!result.ok) throw chained(result.error.message, result.error);
    expect(result.value).toMatchObject({ created: 1, updated: 125 });
    expect(result.value.rows[0]).toMatchObject({ n: 2001, outcome: 'updated', match: 'same-text-and-blank-sender' });
    expect(result.value.rows[999]).toMatchObject({ n: 3000, outcome: 'new' });

    expectOk(await store.dispatch(ImportQuestions, { dealId, rows }));
    const questions = dealQuestions(store.get(), dealId);
    expect(questions).toHaveLength(3000);
    expect(questions.filter(({ text }) => text === original[0].text).map(({ n }) => n)).toEqual([2001, 3000]);
    expect(questions.filter(({ response }) => response === 'Sent.')).toHaveLength(125);
    const importId = lastImport(store.get(), dealId)?.id;
    const again = await store.dispatch(ImportQuestions, { dealId, rows });
    expect(again.ok && again.value.unchanged).toBe(true);
    expect(lastImport(store.get(), dealId)?.id).toBe(importId);
  });
});
