import { processDeadlines } from '../setup/processDeadlines';
// History: a record's audit entries, newest first, with its last editor (step 3 of the CLI plan).
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { make as makeDraftStore, dealWithQuestion } from './draftsFixture';
import type { AuditEntry } from '../../src/domain/model';
import { History } from '../../src/app/actions/readAudit';
import { EditQuestionField, SetQuestionStatus, SetResponse, UseAsResponse } from '../../src/app/commands/questions';
import { AttachDocumentToFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { emptyDeal, largeDeal, make, refusal } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const read = (made: ReturnType<typeof make>, deal: string, kind: string, record: string, page?: number) =>
  History.run(made.store, History.input.parse({ deal, kind, record, page }));

describe('History', () => {
  it('lists a question by its number, newest first, with the person who changed it last', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const question = dealQuestions(made.store.get(), dealId)[41];
    const base = { dealId, questionId: question.id };
    const edited = await made.store.dispatch(EditQuestionField, { ...base, field: 'workstream', value: 'Tax' });
    expectOk(edited);
    expectOk(await made.store.dispatch(SetQuestionStatus, { ...base, status: 'closed' }));
    const history = await read(made, dealId, 'question', String(question.n));
    expectOk(history);
    if (!history.ok) return;
    const kinds = history.value.items.map((entry) => entry.kind);
    expect(kinds.slice(0, 2)).toEqual(['status', 'edited']);
    expect(history.value.items[0]).toMatchObject({ field: 'status', to: 'closed' });
    expect(history.value.lastEditor).toBe(history.value.items[0].actor);
    const times = history.value.items.map((entry) => entry.at);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it.each([
    ['42', { questionNumber: 42 }],
    ['q_missing', { recordId: 'q_missing' }],
  ] as const)('names the missing question %s', async (reference, detail) => {
    const made = make();
    const dealId = await emptyDeal(made);
    const result = await read(made, dealId, 'question', reference);
    expect(result).toMatchObject({ ok: false, error: { kind: 'notFound', ...detail } });
  });

  it('lists a finding by its id after it is closed and reopened', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const finding = dealFindings(made.store.get(), dealId)[3];
    for (const status of ['closed', 'open'] as const) {
      await made.store.dispatch(SetFindingStatus, { dealId, findingId: finding.id, status });
    }
    const history = await read(made, dealId, 'finding', finding.id);
    expect(history.ok && history.value.items.filter((entry) => entry.kind === 'status')).toHaveLength(2);
  });

  it('gives a finding who closed it, its last change and its previous version, as its page shows them', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const finding = dealFindings(made.store.get(), dealId)[4];
    await made.store.dispatch(SetFindingStatus, { dealId, findingId: finding.id, status: 'closed' });
    const history = await read(made, dealId, 'finding', finding.id);
    if (!history.ok) throw new Error('read failed');
    const closing = history.value.items.find((entry) => entry.kind === 'status');
    expect(history.value.standing).toEqual({
      last: closing, closedBy: closing!.actor.split(' · ')[0], previous: undefined, previousReview: null,
    });
    const question = dealQuestions(made.store.get(), dealId)[2];
    const asked = await read(made, dealId, 'question', question.id);
    expect(asked.ok && asked.value.standing).toBeNull();
  });

  it('gives a finding its previous version and the review it cleared', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const finding = dealFindings(made.store.get(), dealId)[6];
    made.store.get().findings[finding.id] = {
      ...finding, origin: 'ai', sources: [{ docId: 'term-sheet', doc: 'Term sheet.pdf', loc: 'p. 1' }],
    };
    const base = { recordId: finding.id, dealId, actor: 'adoe', at: '2026-11-17T10:00:00.000Z' };
    const review = { by: 'sroe', at: '2026-11-16T10:00:00.000Z' };
    const entries = [
      { ...base, kind: 'reassessed', opId: 'op_update',
        from: [['The old [2], [2019], $[250]', { cite: 2, before: ' ' }, ' words.']],
        to: ['The new words.'] },
      { ...base, kind: 'unreviewed', opId: 'op_update', from: review },
    ];
    made.repo.audit = (async () => ({ ok: true, value: entries })) as never;
    const history = await read(made, dealId, 'finding', finding.id);
    expect(history.ok && history.value.standing).toMatchObject({
      previous: { at: base.at, text: 'The old [2], [2019], $[250] words.' }, previousReview: review,
    });
  });

  it('reads the history again each time, as another PC may have added to it', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const question = dealQuestions(made.store.get(), dealId)[9];
    const audit = vi.spyOn(made.repo, 'audit');
    await read(made, dealId, 'question', question.id);
    await read(made, dealId, 'question', question.id);
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it('keeps the document an entry refers to', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const finding = dealFindings(made.store.get(), dealId)[5];
    const attach = { dealId, findingId: finding.id, doc: 'Side letter.pdf', docId: 'side-letter' };
    expectOk(await made.store.dispatch(AttachDocumentToFinding, attach));
    const history = await read(made, dealId, 'finding', finding.id);
    expect(history.ok && history.value.items[0]).toMatchObject({
      kind: 'document', recordId: finding.id, ref: { doc: 'Side letter.pdf' },
    });
  });

  it('pages a long history and gives a record with no history an empty page', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const question = dealQuestions(made.store.get(), dealId)[7];
    for (let index = 0; index < 60; index++) {
      const value = index % 2 ? 'Tax' : 'Legal';
      await made.store.dispatch(EditQuestionField, { dealId, questionId: question.id, field: 'workstream', value });
    }
    const first = await read(made, dealId, 'question', question.id);
    expect(first.ok && [first.value.pages, first.value.total, first.value.items.length]).toEqual([3, 61, 25]);
    const quiet = dealQuestions(made.store.get(), dealId)[500];
    const none = await read(made, dealId, 'question', quiet.id);
    expect(none.ok && none.value.items.every((entry) => entry.kind === 'created')).toBe(true);
  });

  it('refuses a record the deal does not have, and a kind that is not a record', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    expect(refusal(await read(made, dealId, 'finding', 'f_nope'))?.kind).toBe('notFound');
    expect(refusal(await read(made, dealId, 'question', '99999'))?.kind).toBe('notFound');
    expect(History.input.safeParse({ deal: dealId, kind: 'doc', record: 'x' }).success).toBe(false);
  });

  it('is a failed read, not an empty history, when the audit cannot be read', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    made.repo.audit = (async () => ({ ok: false, error: { kind: 'failed', message: 'disk on fire' } })) as never;
    const question = dealQuestions(made.store.get(), dealId)[1];
    expect(refusal(await read(made, dealId, 'question', question.id))).toMatchObject({ message: 'disk on fire' });
  });
});

it.each(['finding', 'question'] as const)('shows plain %s audit text while keeping the raw entry', async (kind) => {
  const made = make();
  const dealId = await largeDeal(made);
  const state = made.store.get();
  const sources = [{ docId: 'terms', doc: 'Terms.pdf', loc: 'p. 1' }];
  const finding = dealFindings(state, dealId)[0];
  const question = dealQuestions(state, dealId)[0];
  const recordId = kind === 'finding' ? finding.id : question.id;
  state.findings[finding.id] = { ...finding, origin: 'ai', sources };
  const provenance = { origin: 'chat' as const, sources, actor: 'user', at: question.updatedAt };
  state.questions[question.id] = { ...question, provenance };
  const entry: AuditEntry = {
    recordId, dealId, actor: 'user', at: question.updatedAt, opId: 'edit',
    ...(kind === 'finding'
      ? { kind: 'edited', field: 'body', from: [['Before.', { cite: 1 }]], to: [['After.', { cite: 1 }]] }
      : { kind: 'response', field: 'response', to: ['After.', { cite: 1, before: ' ' }] }),
  };
  made.repo.audit = async () => ({ ok: true, value: [entry] });
  const history = await read(made, dealId, kind, recordId);
  const expected = kind === 'finding' ? { from: ['Before.'], to: ['After.'] } : { to: 'After.' };
  expect(history.ok && history.value.items[0]).toMatchObject(expected);
  const stored = await made.store.loadAudit(recordId);
  expect(stored.ok && stored.value[0].to).toEqual(entry.to);
});

it('withdrawn response projects historical pieces', async () => {
  const { store } = makeDraftStore();
  const { dealId, qid } = await dealWithQuestion(store);
  const target = { dealId, questionId: qid };
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  resultValue(await store.dispatch(UseAsResponse, { ...target, text: 'Literal [^2]. [^1]', sources }));
  resultValue(await store.dispatch(SetResponse, { ...target, response: '' }));
  expect(store.get().questions[qid].provenance).toBeUndefined();
  const raw = resultValue(await store.loadAudit(qid));
  expect(raw).toContainEqual(expect.objectContaining({
    kind: 'responseWithdrawn', from: ['Literal [^2].', { cite: 1, before: ' ' }],
  }));
  const input = History.input.parse({ deal: dealId, kind: 'question', record: qid });
  const history = resultValue(await History.run(store, input));
  expect(history.items).toContainEqual(expect.objectContaining({ kind: 'responseWithdrawn', from: 'Literal [^2].' }));
});
