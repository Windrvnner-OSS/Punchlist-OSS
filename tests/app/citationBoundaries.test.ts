// @vitest-environment node
import { expect, it } from 'vitest';
import { deletedVersionText, type DeletedRow } from '../../src/app/deletedView';
import { findingHistory } from '../../src/app/findings';
import { qaListed } from '../../src/app/state';
import { answerText } from '../../src/app/threads';
import { findingsSheet, questionsSheet } from '../../src/domain/importExport';
import { setResponse } from '../../src/domain/transitions';
import type { AuditEntry, Finding, Question, Source } from '../../src/domain/model';

const sources: Source[] = [{ doc: 'Credit Agreement.pdf', docId: 'credit', loc: 'p. 4' }];
const response = 'Clause [2019] applies.  [1][1] Date unknown. [absent]';
const provenance = { origin: 'ai' as const, sources, actor: '', at: '' };
const question = { n: 5, text: 'Which clause applies?', response, provenance, askedBy: '', workstream: '' } as Question;

it('retains the citation number in Q&A filtering until the spelling change', () => {
  const state = { conflicts: {}, deals: {}, prefs: { model: null, qaSeen: {} } };
  expect(qaListed(state, question, { status: 'all', workstream: '', text: '1' })).toBe(true);
});

it('keeps the original response and its markers in a deleted question', () => {
  const row = { t: { kind: 'question' }, snapshot: question } as DeletedRow;
  expect(deletedVersionText(row)).toBe(response);
});

it('omits absence annotations but keeps numeric marks in a deleted finding', () => {
  const row = { t: { kind: 'finding' }, snapshot: { body: [response] } } as DeletedRow;
  expect(deletedVersionText(row)).toBe('Clause [2019] applies.  [1][1] Date unknown.');
});

it('keeps the legacy marker-free projection of earlier finding words', () => {
  const previous = { kind: 'reassessed', from: [response], to: ['Rechecked.'], at: '' } as AuditEntry;
  expect(findingHistory({ audit: { finding: [previous] } }, 'finding').previous?.text)
    .toBe('Clause applies. Date unknown.');
});

it('keeps prose brackets when a chat answer drops its citations', () => {
  expect(answerText({ id: 'answer', role: 'ai', state: 'done', at: '', text: response, sources }))
    .toBe('Clause [2019] applies. Date unknown.');
});

it('preserves repetitions and spacing in a saved response and its audit entry', () => {
  const result = setResponse({ ...question, response: '' }, response, provenance, undefined, { at: '', actor: '' });
  expect(result).toMatchObject({ ok: true, value: { question: { record: { response }, audit: [{ to: response }] } } });
});

it('uses the existing finding export projection and still lists the source column', () => {
  const finding = { body: [response], sources, raisedAt: '2026-12-01T00:00:00.000Z' } as Finding;
  const [headings, row] = findingsSheet([finding]);
  expect(row[headings.indexOf('Detail')]).toBe('Clause [2019] applies. Date unknown.');
  expect(row[headings.indexOf('Sources')]).toBe('Credit Agreement.pdf · p. 4');
});

it('keeps numeric marks but removes draft absence annotations from the Q&A export', () => {
  const [headings, row] = questionsSheet([question]);
  expect(row[headings.indexOf('Response')]).toBe('Clause [2019] applies.  [1][1] Date unknown.');
});
