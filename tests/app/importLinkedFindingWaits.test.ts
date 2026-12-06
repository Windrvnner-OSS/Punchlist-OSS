// @vitest-environment node
import { expect, it } from 'vitest';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { dealFindings, dealQuestions, type State } from '../../src/app/state';
import { resultValue } from '../../src/domain/result';
import { FINDINGS, largeDeal, make, QUESTIONS } from './dealKit';

const LINKED = 300;
const IN_TWO_VERSIONS = 50;

/** A 2,000-question deal where the first 300 questions are linked to the 150 findings, 50 of them in two versions. */
async function linkedDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  const { store } = made;
  const findings = dealFindings(store.get(), dealId).slice(0, FINDINGS);
  const state = store.get();
  const questions = dealQuestions(state, dealId);
  const linked = Object.fromEntries(questions.slice(0, LINKED).map((question, at) =>
    [question.id, { ...question, linkedFinding: findings[at % FINDINGS].id }]));
  const conflicts = Object.fromEntries(findings.slice(0, IN_TWO_VERSIONS).map((finding) => [
    finding.id, { kind: 'finding' as const, id: finding.id, dealId, versions: [] },
  ]));
  (store as unknown as { set(next: State): void }).set({
    ...state, questions: { ...state.questions, ...linked }, conflicts,
  });
  return { store, dealId, questions: dealQuestions(store.get(), dealId) };
}

const rowsFor = (questions: { n: number; text: string }[], response: (at: number) => string) =>
  questions.map(({ n, text }, at) => ({
    n, text, askedBy: 'Counsel', received: '2026-11-01', workstream: 'Financing', priority: 'High' as const,
    response: response(at), respondedBy: '', responded: '', status: '' as const,
  }));

it('waits a row with a response whose linked finding is in two versions, and imports the rest', async () => {
  const { store, dealId, questions } = await linkedDeal();
  const rows = rowsFor(questions, () => 'Sent.');
  const waitingQuestions = questions.slice(0, LINKED).filter((_, at) => at % FINDINGS < IN_TWO_VERSIONS);
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows }));
  expect(preview.waiting).toBe(waitingQuestions.length);
  expect(preview.updated).toBe(QUESTIONS - waitingQuestions.length);
  const applied = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  expect(applied.updated).toBe(QUESTIONS - waitingQuestions.length);
  const after = dealQuestions(store.get(), dealId);
  const held = new Set(waitingQuestions.map(({ id }) => id));
  expect(after.filter(({ id }) => held.has(id)).every(({ response }) => response === '')).toBe(true);
  expect(after.filter(({ id }) => !held.has(id)).every(({ response }) => response === 'Sent.')).toBe(true);
});

it('does not wait a row with no response on a linked finding in two versions', async () => {
  const { store, dealId, questions } = await linkedDeal();
  const rows = rowsFor(questions, () => '');
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows }));
  expect(preview.waiting).toBe(0);
});
