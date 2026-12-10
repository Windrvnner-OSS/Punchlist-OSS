// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { LISTED } from '../../src/app/commands/issuesList';
import { CreateQuestion } from '../../src/app/commands/questions';
import { findingHistory } from '../../src/app/findings';
import { initialState, type State } from '../../src/app/state';
import { derivedId } from '../../src/domain/derivedId';
import { Question, type AuditEntry } from '../../src/domain/model';
import { scaleMemoInput } from '../fixtures/memoScale';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { make } from './importKit';

const at = '2026-11-17T10:00:00.000Z';
const funding = 'The draw conditions do not match the signed term sheet';
const { deal, findings } = scaleMemoInput;
const finding = findings[0];
const questions = portfolioQuestions();

function audit(kind: AuditEntry['kind'], op: string, fields: Partial<AuditEntry> = {}): AuditEntry {
  return { kind, opId: derivedId('op', [op]), recordId: finding.id, dealId: deal.id, actor: 'adoe', at, ...fields };
}

function dealRecords(state: State, dealId: string) {
  const sites = ['North', 'South', 'Central'];
  for (const site of sites) {
    for (const record of findings) {
      const id = derivedId('f', [dealId, site, record.id]);
      state.findings[id] = { ...record, id, dealId, title: `${site} site: ${record.title}` };
    }
  }
  for (const [index, text] of questions.entries()) {
    const id = derivedId('q', [dealId, text]);
    state.questions[id] = Question.parse({ id, dealId, n: index + 1, rev: 1, createdAt: at, updatedAt: at, text });
  }
}

it('associates a closing note with the close and ignores a later undone closing', () => {
  const state = initialState();
  dealRecords(state, deal.id);
  state.findings[finding.id] = finding;
  const close = audit('status', 'close', { to: 'closed', actor: 'adoe · Office PC' });
  const note = audit('note', 'close', { text: 'Counsel confirmed clause 7.4 governs the draw.' });
  const undone = audit('status', 'undone-close', { to: 'closed', actor: 'sroe' });
  const listed = audit('edited', 'list-import', { text: LISTED });
  state.audit[finding.id] = [
    audit('created', 'raise'), close, note, undone, audit('undone', 'undo', { undoes: undone.opId }), listed,
  ];
  expect(findingHistory(state, finding.id)).toEqual({
    last: close, closedBy: 'adoe', previous: undefined, previousReview: null,
  });
  expect(findingHistory(state, 'missing').closedBy).toBe('');
});

it('pairs the cleared review with the last reassessment that changed the words', () => {
  const state = initialState();
  dealRecords(state, deal.id);
  state.findings[finding.id] = finding;
  const from = [
    ['The term sheet gives a 1.30x lock-up test.', { cite: 2 }],
    'Clause [draft] applies.',
  ];
  const to = ['The executed agreement sets the lock-up test at 1.25x.'];
  const previous = audit('reassessed', 'update-from-documents', { from, to });
  const previousReview = { by: 'sroe', at: '2026-11-16T10:00:00.000Z' };
  const unchanged = audit('reassessed', 'checked-again', { from: to, to });
  const note = audit('note', 'follow-up', { text: 'Reviewed the executed credit agreement.' });
  state.audit[finding.id] = [
    previous, audit('unreviewed', 'update-from-documents', { from: previousReview }),
    unchanged, audit('unreviewed', 'checked-again', { from: { by: 'broe', at } }), note,
  ];
  expect(findingHistory(state, finding.id)).toMatchObject({ last: note, previousReview,
    previous: { at, text: 'The term sheet gives a 1.30x lock-up test. Clause [draft] applies.' },
  });
});

it('looks up the exact deal, question and two same-title findings after the creates land', async () => {
  const { store } = make();
  await store.boot();
  const madeDeal = await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] });
  if (!madeDeal.ok) throw chained(madeDeal.error.message, madeDeal.error);
  const [dealId] = Object.keys(store.get().ops[madeDeal.value.opId].resultRevs ?? {});
  expect(store.get().deals[dealId]).toMatchObject({ name: deal.name });
  dealRecords(store.get(), dealId);

  const input = { dealId, title: funding, workstream: 'Legal' };
  const firstBody = ['The term sheet requires an executed PPA.'];
  const secondBody = ['The base case assumes the draft is enough.'];
  const first = await store.dispatch(CreateFinding, { ...input, body: firstBody });
  const second = await store.dispatch(CreateFinding, { ...input, body: secondBody });
  const text = 'Which conditions in the signed term sheet remain outstanding for first draw?';
  const question = await store.dispatch(CreateQuestion, { dealId, text });
  if (!first.ok || !second.ok || !question.ok) throw new Error('Could not create the records');

  const state = store.get();
  const [firstId] = Object.keys(state.ops[first.value.opId].resultRevs ?? {});
  const [secondId] = Object.keys(state.ops[second.value.opId].resultRevs ?? {});
  const [questionId] = Object.keys(state.ops[question.value.opId].resultRevs ?? {});
  expect(firstId).not.toBe(secondId);
  expect(state.findings[firstId]).toMatchObject({ title: funding, body: firstBody });
  expect(state.findings[secondId]).toMatchObject({ title: funding, body: secondBody });
  expect(state.questions[questionId]).toMatchObject({ dealId, text, n: questions.length + 1 });
});

it('history plain text does not depend on live provenance', () => {
  const from = [['Original [^2].', { cite: 1, before: ' ' }]];
  const to = [['Replacement.', { cite: 1, before: ' ' }]];
  const entry = audit('reassessed', 'changed-map', { from, to });
  const state = initialState();
  state.findings[finding.id] = { ...finding, origin: 'human', sources: [], body: ['Replacement.'] };
  state.audit[finding.id] = [entry];
  const shown = findingHistory(state, finding.id);
  expect(shown.last).toMatchObject({ from: ['Original [^2].'], to: ['Replacement.'] });
  expect(shown.previous?.text).toBe('Original [^2].');
  expect(state.audit[finding.id][0]).toMatchObject({ from, to });
});
