// @vitest-environment node
import { expect, it } from 'vitest';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { CreateQuestion } from '../../src/app/commands/questions';
import { dealFindings, dealQuestions } from '../../src/app/state';
import type { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { FINDINGS, largeDeal, make, QUESTIONS } from './dealKit';

const LINKED = 300;
const IN_TWO_VERSIONS = 100;

/**
 * A 2,000-question deal with 150 findings, plus 300 more questions each linked to one finding; another PC has
 * changed 100 of the findings, so the repository holds 100 real conflicts after the sync.
 */
async function linkedDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  const { store, repo } = made;
  const findings = dealFindings(store.get(), dealId).slice(0, FINDINGS);
  for (let at = 0; at < LINKED; at++) {
    const text = `Linked request ${at + 1}`;
    const linkedFinding = findings[at % FINDINGS].id;
    resultValue(await store.dispatch(CreateQuestion, { dealId, text, linkedFinding }, { quiet: true }));
  }
  for (const finding of findings.slice(0, IN_TWO_VERSIONS)) {
    expect(repo.peer.edit('finding', finding.id, { ...finding, title: 'Peer version' }, ELSEWHERE)).toBe('conflict');
  }
  await store.refreshSync();
  const inTwo = new Set(Object.keys(store.get().conflicts));
  expect(inTwo.size).toBeGreaterThanOrEqual(IN_TWO_VERSIONS);
  const questions = dealQuestions(store.get(), dealId);
  const waiting = questions.filter(({ linkedFinding }) => linkedFinding && inTwo.has(linkedFinding));
  expect(waiting).toHaveLength(LINKED / FINDINGS * IN_TWO_VERSIONS);
  return { store, dealId, questions, waiting };
}

const rowsFor = (questions: Question[], response: string) =>
  questions.map(({ n, text, askedBy, received, workstream, priority }) => ({
    n, text, askedBy, received, workstream, priority, response, respondedBy: '', responded: '', status: '' as const,
  }));

it('waits a row on a linked finding in two versions, and imports the rest', { timeout: 60_000 }, async () => {
  const { store, dealId, questions, waiting } = await linkedDeal();
  const rows = rowsFor(questions, 'Sent.');
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows }));
  expect(preview.waiting).toBe(waiting.length);
  expect(preview.updated).toBe(questions.length - waiting.length);
  const applied = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  expect(applied.updated).toBe(questions.length - waiting.length);
  const held = new Set(waiting.map(({ id }) => id));
  const after = dealQuestions(store.get(), dealId);
  expect(after.filter(({ id }) => held.has(id)).every(({ response }) => response === '')).toBe(true);
  expect(after.filter(({ id }) => !held.has(id)).every(({ response }) => response === 'Sent.')).toBe(true);
  expect(questions.length).toBeGreaterThan(QUESTIONS);
});

it('does not wait a row with no response on a linked finding in two versions', { timeout: 60_000 }, async () => {
  const { store, dealId, questions } = await linkedDeal();
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows: rowsFor(questions, '') }));
  expect(preview.waiting).toBe(0);
});
