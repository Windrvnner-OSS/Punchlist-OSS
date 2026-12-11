import { expectOk } from '../expectOk';
import { it, expect } from 'vitest';
import { plainCited } from '../../src/domain/citedValue';
import { ok, resultValue } from '../../src/domain/result';
import { History } from '../../src/app/actions/readAudit';
import { prepareDraftAcceptance } from '../../src/app/confirmationPolicy';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { TakeFromQaLog } from '../../src/app/commands/qaLogs';
import { SetResponse, SetQuestionStatus, UseAsResponse } from '../../src/app/commands/questions';
import { RequestDraft, AcceptDraft, RestoreQuestionSnapshot } from '../../src/app/commands/drafts';
import { dealWithQuestion, make, settle } from './draftsFixture';

it.each([
  { quotation: 'Old text [^5]. [^absent]', text: '', sources: [], expected: 'Old text [^5]. [^absent]' },
  { quotation: 'Old [^5].', text: 'New. [^1]', sources: [
    { doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' },
  ], expected: 'Old [^5].\n\nNew.' },
])('shows draft history as $expected without changing the stored entry', async (example) => {
  const { expected, ...reply } = example;
  const { store } = make({ draft: async () => ok({ status: 'found', ...reply }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expectOk(await store.dispatch(AcceptDraft, { dealId, questionId: qid }));
  const historyInput = History.input.parse({ deal: dealId, kind: 'question', record: qid });
  const history = resultValue(await History.run(store, historyInput));
  expect(history.items.find((entry) => entry.kind === 'response')?.to).toBe(expected);
  const audit = resultValue(await store.loadAudit(qid));
  expect(audit.find((entry) => entry.kind === 'response')?.to).toEqual(store.get().questions[qid].response);
  expect(plainCited(store.get().questions[qid].response)).toBe(expected);
});

it('stores a respaced typed edit of a marked response as typed with its markers and sources (#1215)', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expectOk(await store.dispatch(AcceptDraft, { dealId, questionId: qid }));
  const same = await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Terms agreed.' });
  expect(same).toMatchObject({ ok: true, value: { unchanged: true } });
  const edit = await store.dispatch(SetResponse, { dealId, questionId: qid, response: 'Terms  agreed.' });
  expectOk(edit);
  const after = store.get().questions[qid];
  expect(after.response).toEqual(['Terms  agreed.', { cite: 1, before: ' ' }]);
  expect(plainCited(after.response)).toBe('Terms  agreed.');
  expect(after.provenance?.sources).toEqual(sources);
});

it('imports its own plain cell unchanged and a spacing-only cell as the file has it (#1215, #288)', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  await store.dispatch(RequestDraft, { dealId, questionId: qid });
  await settle(store, qid, 'found');
  expectOk(await store.dispatch(AcceptDraft, { dealId, questionId: qid }));
  const stored = store.get().questions[qid];
  const row = (response: string) => [{
    n: stored.n, text: stored.text, askedBy: stored.askedBy, received: '', workstream: '', priority: '',
    response, respondedBy: '', responded: '', status: '',
  } as const];
  const plain = await store.dispatch(ImportQuestions, { dealId, rows: row(plainCited(stored.response)) });
  expect(plain.ok && plain.value.unchanged).toBe(true);
  expect(store.get().questions[qid]).toEqual(stored);
  const spaced = await store.dispatch(ImportQuestions, { dealId, rows: row('Terms  agreed.') });
  expectOk(spaced);
  const after = store.get().questions[qid];
  expect(after.response).toEqual(['Terms  agreed.', { cite: 1, before: ' ' }]);
  expect(plainCited(after.response)).toBe('Terms  agreed.');
  expect(after.provenance?.origin).toBe(stored.provenance?.origin);
  expect(after.provenance?.sources).toEqual(sources);
});

it('keeps the literal markers of a historical human response after taking a sourced draft', async () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'Terms agreed. [^1]', sources }) });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  const response = 'The seller wrote [^1] and [^absent].';
  expectOk(await store.dispatch(SetResponse, { ...target, response }));
  expectOk(await store.dispatch(RequestDraft, target));
  await settle(store, qid, 'found');
  expectOk(await store.dispatch(AcceptDraft, { ...target, replace: true }));
  const input = History.input.parse({ deal: dealId, kind: 'question', record: qid });
  const history = resultValue(await History.run(store, input));
  expect(history.items.filter((entry) => entry.kind === 'response').map((entry) => entry.to))
    .toEqual(['Terms agreed.', response]);
});

const draftSource = { doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' };

it('quoted literal marker shares a number with a fitted citation', async () => {
  const quotation = 'As answered (Q1): Literal [^1].  ';
  const { store } = make({
    draft: async () => ok({ status: 'found', text: 'Confirmed [^1]', quotation, sources: [draftSource] }),
  });
  const { dealId, qid } = await dealWithQuestion(store);
  const request = resultValue(await store.dispatch(RequestDraft, { dealId, questionId: qid }));
  await store.settled(request.opId);
  const text = store.get().questions[qid].draft!.text;
  expect(text).toEqual([quotation + '\n\nConfirmed', { cite: 1, before: ' ' }]);
  expect(plainCited(text)).toBe(quotation + '\n\nConfirmed');
});

it('source-free quotation stays literal through acceptance', async () => {
  const quotation = 'As answered (Q1): No [^absent] was typed.';
  const { store } = make({ draft: async () => ok({ status: 'found', text: '', quotation, sources: [] }) });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  resultValue(await store.dispatch(AcceptDraft, target));
  expect(store.get().questions[qid].response).toBe(quotation);
});

it.each([[32767, 'found'], [32768, 'failed']] as const)(
  'draft limit counts the final composed plain cell (%i)',
  async (length, status) => {
    const quotation = 'Q'.repeat(length - 3);
    const { store } = make({
      draft: async () => ok({ status: 'found', text: 'A [^1]', quotation, sources: [draftSource] }),
    });
    const { dealId, qid } = await dealWithQuestion(store);
    const request = resultValue(await store.dispatch(RequestDraft, { dealId, questionId: qid }));
    await store.settled(request.opId);
    const draft = store.get().questions[qid].draft!;
    expect(draft.status).toBe(status);
    expect(plainCited(draft.text)).toBe(status === 'found' ? quotation + '\n\nA' : '');
  },
);

it('accepting a sourced draft omits absence only in the response', async () => {
  const quotation = 'As answered (Q1): Literal [^absent].';
  const { store } = make({
    draft: async () => ok({
      status: 'found', text: 'Terms [^1].  [^absent]', quotation, sources: [draftSource],
    }),
  });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  const accepted = resultValue(await store.dispatch(AcceptDraft, target));
  const response = [quotation + '\n\nTerms', { cite: 1, before: ' ' }, '.'];
  expect(store.get().questions[qid].response).toEqual(response);
  resultValue(await store.undo(accepted.opId));
  expect(store.get().questions[qid].draft?.text).toEqual([...response, { absent: true, before: '  ' }]);
});

async function questionWithEvidence() {
  const { store } = make({ draft: async () => ok({ status: 'found', text: 'A [^1]', sources: [draftSource] }) });
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  resultValue(await store.dispatch(AcceptDraft, target));
  return { store, target, qid };
}

it('exact plain response is unchanged but typing a printed marker is not', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const noChange = resultValue(await store.dispatch(SetResponse, { ...target, response: 'A' }));
  expect(noChange.unchanged).toBe(true);
  expect(noChange).not.toHaveProperty('message');
  const changed = resultValue(await store.dispatch(SetResponse, { ...target, response: 'A [^1]' }));
  expect(changed.unchanged).not.toBe(true);
  expect(store.get().questions[qid]).toMatchObject({
    response: 'A [^1]', provenance: { origin: 'human', sources: [] },
  });
});

it('chat accepts only valid source markers as atoms', async () => {
  const { store, target, qid } = await questionWithEvidence();
  resultValue(await store.dispatch(UseAsResponse, { ...target, text: 'A [^1] [^2]', sources: [draftSource] }));
  expect(store.get().questions[qid].response).toEqual(['A', { cite: 1, before: ' ' }, ' [^2]']);
  expect(plainCited(store.get().questions[qid].response)).toBe('A [^2]');
});

it('changed response keeps old points in history and snapshot', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const oldResponse = ['A', { cite: 1, before: ' ' }];
  const edit = resultValue(await store.dispatch(SetResponse, { ...target, response: 'B' }));
  const history = resultValue(await store.loadAudit(qid));
  expect(history).toContainEqual(expect.objectContaining({ kind: 'response', from: oldResponse, to: 'B' }));
  resultValue(await store.undo(edit.opId));
  expect(store.get().questions[qid].response).toEqual(oldResponse);
  resultValue(await store.dispatch(UseAsResponse, { ...target, text: 'C [^1]', sources: [draftSource] }));
  const nextResponse = ['C', { cite: 1, before: ' ' }];
  resultValue(await store.dispatch(SetQuestionStatus, { ...target, status: 'open' }));
  resultValue(await store.dispatch(SetResponse, { ...target, response: '' }));
  expect(resultValue(await store.loadAudit(qid))).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'response', from: oldResponse, to: nextResponse }),
    expect.objectContaining({ kind: 'responseWithdrawn', from: nextResponse }),
  ]));
});

it('rejects an out-of-range question atom through restore or kept choice', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const original = store.get().questions[qid];
  const mismatched = { ...original, id: 'q_01HZZZZZZZZZZZZZZZZ0000001' };
  expect(await store.dispatch(RestoreQuestionSnapshot, { ...target, snapshot: mismatched })).toMatchObject({
    ok: false, error: { recordId: qid, message: 'Snapshot does not match this question' },
  });
  const invalid = ['A', { cite: 2 }];
  const draft = { status: 'found' as const, text: invalid, sources: [draftSource], forWording: '' };
  for (const snapshot of [{ ...original, response: invalid }, { ...original, draft }]) {
    const result = await store.dispatch(RestoreQuestionSnapshot, { ...target, snapshot });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('source') } });
    expect(store.get().questions[qid]).toEqual(original);
  }
});

it('typed and worksheet respaces preserve source and atom order', async () => {
  const { store, target, qid } = await questionWithEvidence();
  resultValue(await store.dispatch(UseAsResponse, { ...target, text: 'A [^1] [^1] B', sources: [draftSource] }));
  const before = store.get().questions[qid];
  const edit = resultValue(await store.dispatch(SetResponse, { ...target, response: 'A\tB' }));
  const atoms = [{ cite: 1, before: ' ' }, { cite: 1, before: ' ' }];
  const typed = ['A', ...atoms, '\tB'];
  expect(store.get().questions[qid]).toMatchObject({ response: typed, provenance: before.provenance });
  resultValue(await store.undo(edit.opId));
  expect(store.get().questions[qid]).toMatchObject({ response: before.response, provenance: before.provenance });
  resultValue(await store.dispatch(SetResponse, { ...target, response: 'A\tB' }));
  const fromLog = resultValue(await store.dispatch(TakeFromQaLog, {
    dealId: target.dealId, set: { [qid]: { response: 'A  B' } }, displaced: {},
  }));
  const fromCell = ['A', ...atoms, '  B'];
  expect(store.get().questions[qid]).toMatchObject({ response: fromCell, provenance: before.provenance });
  expect(resultValue(await store.loadAudit(qid))).toContainEqual(
    expect.objectContaining({ kind: 'response', from: typed, to: fromCell }),
  );
  resultValue(await store.undo(fromLog.opId));
  expect(store.get().questions[qid].response).toEqual(typed);
});

it('same rendered response with different pieces invalidates approval', async () => {
  const { store, target, qid } = await questionWithEvidence();
  resultValue(await store.dispatch(SetResponse, { ...target, response: 'A [^1]' }));
  resultValue(await store.dispatch(SetQuestionStatus, { ...target, status: 'open' }));
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  const current = store.get().questions[qid];
  const over = ['A', { cite: 1, before: ' ' }];
  expect((await store.dispatch(AcceptDraft, { ...target, replace: true, over })).ok).toBe(false);
  expect((await store.dispatch(UseAsResponse, { ...target, text: 'C', sources: [], over })).ok).toBe(false);
  expect(store.get().questions[qid]).toEqual(current);
});

it('stale refusal projects words while hosted over compares pieces', async () => {
  const { store, target, qid } = await questionWithEvidence();
  resultValue(await store.dispatch(SetQuestionStatus, { ...target, status: 'open' }));
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  const question = store.get().questions[qid];
  const over = ['B', { cite: 1, before: ' ' }];
  const cases = [
    [await store.dispatch(AcceptDraft, { ...target, replace: true, over }), 'A'],
    [await store.dispatch(UseAsResponse, { ...target, text: 'C [^1]', sources: [draftSource], over }), 'C'],
    [prepareDraftAcceptance(store, { ...target, replacement: { over, typed: 'Typed' } }), 'Typed'],
  ] as const;
  for (const [result, intent] of cases) {
    expect(result).toMatchObject({ ok: false, error: { stale: { recordId: qid, intent, base: 'B', current: 'A' } } });
  }
  expect(store.get().questions[qid]).toEqual(question);
});

it('materialized confirmation checks the saved response', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const initial = store.get().questions[qid];
  resultValue(await store.dispatch(SetQuestionStatus, { ...target, status: 'open' }));
  await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
  const actions = resultValue(prepareDraftAcceptance(store, {
    ...target, replacement: { over: initial.response, typed: '  A' },
  }));
  // Deliver a different projection with the acknowledged revision to isolate piece checking from revision checking.
  let sawSave = false;
  const unsubscribe = store.subscribe((state) => {
    const question = state.questions[qid];
    if (sawSave || plainCited(question.response) !== '  A') return;
    sawSave = true;
    state.questions[qid] = { ...question, response: '  A' };
  });
  try {
    expect(await actions.run()).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(sawSave).toBe(true);
    expect(store.get().questions[qid].draft?.status).toBe('found');
    const record = resultValue(await store.services.repo.get('question', qid));
    expect(record?.envelope.data).toMatchObject({ response: ['  A', { cite: 1, before: ' ' }] });
  } finally {
    unsubscribe();
  }
});

it('reports an invalid draft citation as such when setting a response', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const state = store.get();
  const question = state.questions[qid];
  const draft = { status: 'found' as const, forWording: '', text: ['Draft', { cite: 1 }], sources: [] };
  const withInvalidDraft = { ...state, questions: { ...state.questions, [qid]: { ...question, draft } } };
  const result = SetResponse.plan(withInvalidDraft, { ...target, response: 'New answer' }, store.planContext(''));
  expect(result).toMatchObject({
    ok: false, error: { message: 'A citation does not name a source on this draft' },
  });
});

it('restores an answered snapshot with an empty response through Undo’s restore command', async () => {
  const { store, target, qid } = await questionWithEvidence();
  const snapshot = { ...store.get().questions[qid], status: 'answered' as const, response: '' };
  expect(await store.dispatch(RestoreQuestionSnapshot, { ...target, snapshot })).toMatchObject({ ok: true });
  expect(store.get().questions[qid]).toMatchObject({ status: 'answered', response: '' });
});
