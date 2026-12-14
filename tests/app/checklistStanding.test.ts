import { contentMark } from '../../src/domain/versions';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { linksForAsk } from '../../src/app/askSubmission';
import { checklistQuestionTarget } from '../../src/app/checklistQuestion';
import { ApplyItemResolution, isFlagged } from '../../src/app/commands/itemResolution';
import { Question } from '../../src/domain/model';
import { describe, it, expect } from 'vitest';
import { AddDealItems, SetItemsOff } from '../../src/app/commands/checklist';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { itemId } from '../../src/domain/checklist';
import { ok, resultValue } from '../../src/domain/result';
import { actionData } from './hostedChecklistFixture';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { initialState, itemStanding, settledQuestions, unresolvedTargets, type State } from '../../src/app/state';
import type { Finding, Tombstone } from '../../src/domain/model';
import type { ChecklistRow } from '../../src/ports';

const D = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const F = 'f_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const finding = (patch: Partial<Finding> = {}): Finding => ({
  id: F, rev: 1, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', dealId: D, title: 'Lock-up ratio differs', workstream: 'Legal',
  status: 'open', raisedAt: '2026-11-01T00:00:00.000Z', body: [], sources: [], origin: 'ai', note: '', reviewed: null,
    updated: false, updatedWhy: '', ...patch,
} as unknown as Finding);
const row = (patch: Partial<ChecklistRow> = {}): ChecklistRow => ({ id: 'i1', text: 'Lock-up ratio matches the term sheet', result: 'finding', findingId: F, docs: [], ...patch });
const state = (patch: Partial<State> = {}): State => ({ ...initialState(), dealLoad: { [D]: 'loaded' }, ...patch });

it('a person mark applies once the item\'s finding is closed, never over an open one', () => {
  const item = (resolution: unknown) => ({ i1: { dealId: D, resolution } }) as unknown as State['items'];
  const closed = { [F]: finding({ status: 'closed' }) };
  const gap = item({ status: 'not-resolved', reason: 'Still missing' });
  expect(itemStanding(state({ findings: closed, items: gap }), D, row())).toEqual({ kind: 'gap' });
  expect(itemStanding(state({ findings: { [F]: finding() }, items: gap }), D, row()).kind).toBe('finding');
  const gone = { kind: 'finding' } as Tombstone;
  expect(itemStanding(state({ tombstones: { [F]: gone }, items: gap }), D, row())).toEqual({ kind: 'gap' });
});

describe('a checklist item whose check raised a finding stands as that finding stands (linking design, sections 10 and 12)', () => {
  it('stays Flagged while the finding is open', () => {
    expect(itemStanding(state({ findings: { [F]: finding() } }), D, row()).kind).toBe('finding');
  });
  it('is Resolved by a person once a person closes the finding', () => {
    const s = state({ findings: { [F]: finding({ status: 'closed' }) } });
    expect(itemStanding(s, D, row())).toMatchObject({ kind: 'person', finding: { id: F } });
  });
  it('is Finding deleted once the finding is deleted, and names the deleted finding so it can be restored', () => {
    const gone = {
      kind: 'finding',
      dealId: D,
      id: F,
      title: 'Lock-up ratio differs',
      at: '2026-11-02T00:00:00.000Z',
      actor: 'adoe',
      snapshot: finding(),
    } as Tombstone;
    expect(itemStanding(state({ tombstones: { [F]: gone } }), D, row())).toEqual({ kind: 'gone', gone });
  });
  it('stays Flagged while the finding has two versions, whatever either says, and names them', () => {
    const versions = { kind: 'finding' as const, id: F, dealId: D, versions: [] };
    expect(itemStanding(state({ findings: { [F]: finding({ status: 'closed' }) }, conflicts: { [F]: versions } }), D, row())).toMatchObject({ kind: 'finding', versions });
    expect(itemStanding(state({ conflicts: { [F]: versions } }), D, row())).toMatchObject({ kind: 'finding', versions });   // one version is a delete
  });
  it('stays as the check left it until the deal’s records are loaded, or when the finding cannot be found at all', () => {
    expect(itemStanding(state({ dealLoad: {}, findings: { [F]: finding({ status: 'closed' }) } }), D, row()).kind).toBe('finding');
    expect(itemStanding(state(), D, row()).kind).toBe('finding');
    expect(itemStanding(state(), D, row({ findingId: undefined })).kind).toBe('finding');
  });
  it('groups the other results as before: gaps, satisfied, and both kinds of not settled', () => {
    expect(['gap', 'satisfied', 'unsettled', 'unchecked'].map((result) => itemStanding(state(), D, row({ result: result as ChecklistRow['result'], findingId: undefined })).kind)).toEqual(['gap', 'satisfied', 'open', 'open']);
  });
});

it('shows exact gap answers, current marks, and unavailable citations', async () => {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Insurance is in place';
  const need = 'Provide the policy endorsement.';
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  const response = 'Endorsement attached.\nPolicy reference 21.';
  const questions = ['First question', 'Second question'];
  const asked = [];
  for (const [index, wording] of questions.entries()) {
    const created = resultValue(await store.dispatch(CreateQuestion, { dealId, text: wording, linkedItem: id }));
    const questionId = created.created!.id;
    const answer = `${response} ${index}`;
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: answer }));
    asked.push({ id: questionId, status: 'open', number: index + 1, response: answer });
  }
  store.services.ai.checklist = async () => ok([row({ id, text, need, result: 'gap', findingId: undefined })]);
  const session = createCatalogSession(store);
  const read = async () => actionData<{ items: unknown[] }>(
    await session.dispatch({ name: 'ChecklistStanding', input: { dealId } }),
  ).items[0];
  const mark = async (fields: Record<string, unknown>) => resultValue(await session.dispatch({
    name: 'MarkItems', input: { dealId, itemId: id, ...fields },
  }));
  try {
    expect(await read()).toMatchObject({ standing: 'gap', need, asked });
    const reason = '  Endorsement excludes the target.  ';
    await mark({ status: 'not-resolved', reason });
    expect(await read()).toMatchObject({ standing: 'gap', resolution: { status: 'not-resolved', reason } });
    const questionId = asked[0].id;
    const response = store.get().questions[questionId].response;
    const source = { kind: 'response', questionId, response: contentMark(response) };
    const resolution = { status: 'resolved', source };
    await mark({ status: 'resolved', questionId });
    expect(await read()).toMatchObject({ standing: 'person', resolution });
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: '' }));
    // #2: a withdrawn response leaves the mark recorded but the item is a gap again
    expect(await read()).toMatchObject({ standing: 'gap', resolution, sourceStatus: 'source no longer present' });
    let inventory = [{ docId: 'policy', name: 'Policy.pdf', folder: '' }];
    store.services.docs.list = async () => ok(inventory);
    await mark({ status: 'resolved', docId: 'policy' });
    inventory = [];
    expect(await read()).toMatchObject({ standing: 'person', sourceStatus: 'source no longer present' });
    await mark({ status: 'clear' });
    expect(await read()).toMatchObject({ standing: 'gap' });
    expect(await read()).not.toHaveProperty('resolution');
    resultValue(await store.dispatch(SetItemsOff, { dealId, off: [id] }));
    expect(await read()).toMatchObject({ standing: 'off' });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

it.each(['gap', 'satisfied'] as const)('direct asks honor a mark overriding a %s result', async (result) => {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Signed agreement';
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  const checked = row({ id, text, result, findingId: undefined });
  store.services.ai.checklist = async () => ok([checked]);
  await store.refreshChecklist(dealId, true);
  const reopened = result === 'satisfied';
  resultValue(await store.dispatch(ApplyItemResolution, {
    dealId, itemId: id, resolution: reopened
      ? { status: 'not-resolved', reason: 'Missing signature' }
      : { status: 'resolved', source: { kind: 'note', text: 'Signed' } },
  }));
  const current = store.get();
  expect(unresolvedTargets(current, dealId)).toHaveLength(reopened ? 1 : 0);
  const origin = { kind: 'checklist' as const, itemId: id };
  expect.soft(linksForAsk(current, dealId, origin).ok).toBe(reopened);
  expect(checklistQuestionTarget(current, dealId, checked, false).why === null).toBe(reopened);
});

it('an open finding keeps an item question out of close-out after a later satisfied result', () => {
  const checked = row({
    result: 'satisfied', findingId: undefined,
    sources: [{ doc: 'Agreement', docId: 'doc', loc: 'p. 1' }],
  });
  const raised = finding({ itemId: checked.id });
  const question = Question.parse({
    id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZZ', dealId: D, rev: 1, n: 1, text: 'Confirm ratio', askedBy: 'Lender',
    createdAt: raised.createdAt, updatedAt: raised.updatedAt, linkedItem: { id: checked.id },
  });
  const current = state({ checklists: { [D]: [checked] }, questions: { [question.id]: question } });
  function check(flagged: boolean) {
    expect(isFlagged(current, D, checked.id)).toBe(flagged);
    expect.soft(itemStanding(current, D, checked).kind).toBe(flagged ? 'finding' : 'satisfied');
    const preview = settledQuestions(current, D);
    expect.soft(preview.close).toHaveLength(flagged ? 0 : 1);
    expect.soft(preview.left).toHaveLength(flagged ? 1 : 0);
  }
  current.findings[F] = raised;
  check(true);
  current.findings[F] = { ...raised, status: 'closed' };
  check(false);
  current.conflicts[F] = { kind: 'finding', id: F, dealId: D, versions: [] };
  check(true);
  delete current.conflicts[F];
  delete current.findings[F];
  current.tombstones[F] = {
    kind: 'finding', dealId: D, id: F, title: raised.title, at: raised.updatedAt, actor: 'reviewer', snapshot: raised,
  };
  check(false);
  delete current.tombstones[F];
  current.findings[F] = raised;
  check(true);
});

it('a finding naming a gap blocks stale batch adds and shows its questions on standing', async () => {
  const app = recoveryApp();
  const { store, repo } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Distribution test';
  const id = itemId(dealId, text);
  const raised = finding({ dealId, itemId: id, rev: 0 });
  resultValue(await repo.transaction({
    writes: [{ kind: 'finding', id: F, data: raised, expectedRev: null }],
    index: { dealId, add: [{ kind: 'finding', id: F }] },
  }));
  await store.retryDeal(dealId);
  store.services.ai.checklist = async () => ok([row({ id, text, result: 'gap', findingId: undefined })]);
  await store.refreshChecklist(dealId, true);
  expect(store.get().findings[F].itemId).toBe(id);
  const added = await store.dispatch(AddUnresolved, {
    dealId, add: [{ linkedItem: id, text: 'Confirm the test' }], link: [],
  });
  expect.soft(added.ok).toBe(false);
  const question = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: 'Explain the ratio', linkedFinding: F,
  })).created!;
  const session = createCatalogSession(store);
  try {
    const result = await session.dispatch({ name: 'ChecklistStanding', input: { dealId } });
    expect(actionData(result)).toMatchObject({
      items: [{ standing: 'finding', finding: { id: F }, asked: [{ id: question.id }] }],
    });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
