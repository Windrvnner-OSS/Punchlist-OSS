import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { PreviewCloseSettledQuestions } from '../../src/app/actions/qaMaintenance';
import { findingAskTarget } from '../../src/app/asking';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CloseSettledQuestions } from '../../src/app/commands/closeSettled';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { settledQuestionIds } from '../../src/app/settledView';
import { findingItem, initialState, unresolvedPoints } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { itemId, type Item } from '../../src/domain/checklist';
import { derivedId } from '../../src/domain/derivedId';
import { Question } from '../../src/domain/model';
import { fail, ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { quota, refuse, toAQuestion } from '../adapters/memRepo';
import { scaleMemoInput } from '../fixtures/memoScale';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { make } from './importKit';
import { copyRecoveryDisk, holdRecoveryWrite, recoveryApp } from './recoveryKit';
import { waitForStep } from '../deadlines';

vi.setConfig(processDeadlines('testTimeout'));

const { deal, findings: [sampleFinding] } = scaleMemoInput;
const agreement: ChecklistRow = { id: 'direct', text: 'Executed direct agreement with lender consents',
  result: 'satisfied', docs: [], sources: [{ docId: 'd1', doc: 'Direct Agreement.pdf', loc: 'p. 12' }] };
const insurance: ChecklistRow = { id: 'insurance', text: 'Evidence of insurance for operating assets',
  result: 'satisfied', docs: [], sources: [{ docId: 'd2', doc: 'Insurance Report.pdf', loc: 'p. 8' }] };
const asGap = (row: ChecklistRow): ChecklistRow => ({ ...row, result: 'gap' });

function questionsFor(dealId: string) {
  return portfolioQuestions().map((text, index) => Question.parse({
    id: derivedId('q', [dealId, text]), dealId, n: index + 1, text,
    rev: 1, createdAt: deal.createdAt, updatedAt: deal.updatedAt,
  }));
}

it('shares the existing finding, gap and off-item rules for linked questions and the unresolved list', () => {
  const state = initialState();
  const finding = { ...sampleFinding, dealId: deal.id, status: 'open' as const, itemId: agreement.id };
  const row: ChecklistRow = { ...agreement, result: 'finding', findingId: finding.id };
  const gap = asGap(insurance);
  const link = { id: row.id };
  const item: Item = { ...link, dealId: deal.id, text: row.text, rev: 1, normV: 1, off: false,
    createdAt: deal.createdAt, updatedAt: deal.updatedAt, section: '', subsection: '', from: [] };
  state.dealLoad[deal.id] = 'loaded';
  state.checklists[deal.id] = [row, gap];
  state.findings[finding.id] = finding;
  state.items[item.id] = item;
  const questions = questionsFor(deal.id);
  expect(questions.length).toBeGreaterThan(2000);
  state.questions = Object.fromEntries(questions.map((question) => [question.id, question]));

  const target = () => findingAskTarget(state, state.findings[finding.id], findingItem(state, finding));
  const points = () => unresolvedPoints(state, deal.id).points.map(({ key }) => key);
  expect(target()).toMatchObject({ why: null, links: { linkedFinding: finding.id, linkedItem: row.id } });
  expect(points()).toEqual([`f:${finding.id}`, `i:${gap.id}`]);

  state.findings[finding.id] = { ...finding, status: 'closed' };
  expect(target().why).toBe('This finding is closed');
  expect(points()).toEqual([`i:${gap.id}`]);

  state.findings[finding.id] = finding;
  state.items[item.id] = { ...item, off: true };
  expect(target()).toMatchObject({
    why: 'Its checklist item is turned off', links: { linkedFinding: finding.id, linkedItem: undefined },
  });
  expect(points()).toEqual([`i:${gap.id}`]);
});

async function closeFixture() {
  const { store: base, repo, kv } = make();
  const store = new Store({ ...base.services });
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: 'Wind and Solar Portfolio', folders: [] }));
  const dealId = Object.keys(store.get().deals)[0];
  const questions = questionsFor(dealId);
  questions[0] = { ...questions[0], linkedItem: { id: agreement.id } };
  questions[1] = { ...questions[1], linkedItem: { id: insurance.id } };
  expectOk(await repo.transaction({
    writes: questions.map((q) => ({ kind: 'question', id: q.id, data: q, expectedRev: null })),
    index: { dealId, add: questions.map((q) => ({ kind: 'question', id: q.id })) },
  }));
  await store.loadDeal(dealId, { gaps: false });
  expect(Object.keys(store.get().questions)).toHaveLength(questions.length);
  const ids = questions.slice(0, 2).map(({ id }) => id);
  const rows = (value: ChecklistRow[]) => { store.services.ai.checklist = async () => ok(value); };
  rows([agreement, insurance]);
  await store.refreshChecklist(dealId);
  const statuses = () => ids.map((id) => store.get().questions[id].status);
  return { store, repo, kv, dealId, ids, statuses, rows };
}

const changedSelection = {
  ok: false,
  error: {
    kind: 'rejected', message: '1 question changed since, so nothing was closed',
    closeBlocked: { kind: 'changed', count: 1 },
  },
};

it('refuses stale single and bulk closes, and closes and undoes a fresh selection', async () => {
  const { store, dealId, ids, statuses, rows } = await closeFixture();
  const run = (questionIds: string[]) =>
    store.dispatch(CloseSettledQuestions, { dealId, questionIds }, { idempotencyKey: `close-settled-${dealId}` });
  expect([...settledQuestionIds(store.get(), dealId)]).toEqual(ids);
  rows([agreement, asGap(insurance)]);
  expect(await run(ids)).toMatchObject(changedSelection);
  expect(await run([ids[1]])).toMatchObject(changedSelection);
  // the screen lists only what the public preview returns: a question whose item stopped being settled is not listed
  const preview = resultValue(await PreviewCloseSettledQuestions.run(store, { dealId }));
  expect(preview.items.map(({ questionId }) => questionId)).toEqual([ids[0]]);
  expect(preview.out.items).toEqual([]);
  expect(statuses()).toEqual(['open', 'open']);

  const message = 'The checklist could not be read';
  store.services.ai.checklist = async () => fail({ kind: 'failed', message });
  expect(await run(ids)).toMatchObject({
    ok: false, error: { kind: 'rejected', message, closeBlocked: { kind: 'checklist-unavailable', message } },
  });
  expect(statuses()).toEqual(['open', 'open']);

  rows([agreement, insurance]);
  const close = await run(ids);
  expectOk(close);
  expect(statuses()).toEqual(['closed', 'closed']);
  rows([asGap(agreement), asGap(insurance)]);
  await store.refreshChecklist(dealId);
  expectOk(await store.undo(resultValue(close).opId));
  expect(statuses()).toEqual(['open', 'open']);
});

it('refreshes a retry with unchanged question revisions', async () => {
  const { store, repo, dealId, ids, statuses, rows } = await closeFixture();
  const writable = refuse(repo.shared, toAQuestion, quota, 1);
  const idempotencyKey = `close-settled-${dealId}`;
  const first = await store.dispatch(CloseSettledQuestions, { dealId, questionIds: ids }, { idempotencyKey });
  writable();
  expect(first.ok).toBe(false);
  expect(statuses()).toEqual(['open', 'open']);
  const close = Object.values(store.get().ops).find((op) => op.idempotencyKey === idempotencyKey)!;
  rows([asGap(agreement), insurance]);
  store.closing();
  const restarted = new Store({ ...store.services });
  await restarted.boot();
  expect(await restarted.retryOp(close.id)).toMatchObject(changedSelection);
  expect(ids.map((id) => restarted.get().questions[id].status)).toEqual(['open', 'open']);
});

function holdNextQuestionWrite(repo: ReturnType<typeof make>['repo']) {
  const transaction = repo.transaction.bind(repo);
  let markHeld!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { markHeld = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  repo.transaction = async (change) => {
    if (change.writes.some(({ kind }) => kind === 'question')) {
      repo.transaction = transaction;
      markHeld();
      await wait;
    }
    return transaction(change);
  };
  return { held, release };
}

it('reads the checklist after queued work finishes and refuses a selection that became stale meanwhile', async () => {
  const { store, repo, dealId, ids, statuses, rows } = await closeFixture();
  const pending = holdNextQuestionWrite(repo);
  const edit = store.dispatch(EditQuestionField, {
    dealId, questionId: ids[0], field: 'text', value: 'Provide the signed direct agreement and lender consent letters.',
  });
  await waitForStep(pending.held, 'the blocking checklist write to start');
  const close = store.dispatch(CloseSettledQuestions, { dealId, questionIds: ids });
  await new Promise((resolve) => setTimeout(resolve, 0));
  rows([agreement, asGap(insurance)]);
  pending.release();
  expectOk(await edit);
  expect(await close).toMatchObject(changedSelection);
  expect(statuses()).toEqual(['open', 'open']);
});

it('refuses a queued ask after its finding closes', async () => {
  const { store, repo, dealId } = await closeFixture();
  expectOk(await store.dispatch(CreateFinding, { dealId, title: sampleFinding.title, workstream: 'Legal' }));
  const findingId = Object.keys(store.get().findings)[0];
  const text = 'Which version of the lock-up ratio governs the first distribution?';
  const pending = holdNextQuestionWrite(repo);
  const created = store.dispatch(CreateQuestion, { dealId, text: 'Provide the exposure summary for the new asset.' });
  await waitForStep(pending.held, 'the blocking write before a finding closes');
  const ask = store.dispatch(CreateQuestion, {
    dealId, text, askOrigin: { kind: 'finding', findingId, itemId: null },
  });
  expectOk(await store.dispatch(SetFindingStatus, { dealId, findingId, status: 'closed' }));
  pending.release();
  expectOk(await created);
  expect(await ask).toMatchObject({ ok: false, error: { message: 'This finding is closed' } });
  expect(Object.values(store.get().questions).some((question) => question.text === text)).toBe(false);
});

const askCases = ['checklist', 'linked finding', 'unlinked finding'] as const;

async function askFor(screen: typeof askCases[number], store: Store, dealId: string) {
  if (screen === 'checklist') {
    const items = [{ text: agreement.text, from: [{ layer: 'deal' as const, value: '' }] }];
    expectOk(await store.dispatch(AddDealItems, { dealId, items }));
    const row = { ...asGap(agreement), id: itemId(dealId, agreement.text) };
    return { row, origin: { kind: screen, itemId: row.id } };
  }
  expectOk(await store.dispatch(CreateFinding, { dealId, title: sampleFinding.title, workstream: 'Legal' }));
  // This earlier finding has no own item ID. Its check row names the association.
  const findingId = Object.keys(store.get().findings)[0];
  const row: ChecklistRow = { ...agreement, result: 'finding', findingId };
  return { row, origin: { kind: 'finding' as const, findingId, itemId: screen === 'linked finding' ? row.id : null } };
}

it('leaves a queued finding ask unlinked when a check names its item before the write', async () => {
  const { store, repo, dealId, rows } = await closeFixture();
  const { row, origin } = await askFor('unlinked finding', store, dealId);
  const finding = store.get().findings[row.findingId!];
  expect(findingItem(store.get(), finding)).toBeNull();
  const pending = holdNextQuestionWrite(repo);
  const created = store.dispatch(CreateQuestion, { dealId, text: 'Provide the portfolio insurance certificates.' });
  await waitForStep(pending.held, 'the blocking write before a check names the item');
  const text = 'Which lender consent is needed before the first draw?';
  const ask = store.dispatch(CreateQuestion, { dealId, text, askOrigin: origin });
  rows([row]);
  await store.refreshChecklist(dealId);
  const namedItemId = findingItem(store.get(), finding)?.id;
  pending.release();
  expect(namedItemId).toBe(row.id);
  expectOk(await created);
  expectOk(await ask);
  const saved = Object.values(store.get().questions).find((question) => question.text === text);
  expect(saved?.linkedFinding).toBe(finding.id);
  expect(saved?.linkedItem).toBeUndefined();
});

it.each(askCases)('retries the %s ask from Home with its original association', async (screen) => {
  const { store, repo, kv, dealId, rows } = await closeFixture();
  const { row, origin } = await askFor(screen, store, dealId);
  rows(origin.itemId === null ? [] : [row]);
  await store.refreshChecklist(dealId);
  const text = 'Can you provide the executed direct agreement and the lender consents?';
  const held = holdRecoveryWrite({ store, repo, saved: kv }, (tx) => tx.writes.some(({ kind }) => kind === 'question'));
  const idempotencyKey = origin.kind === 'finding' ? `f-q-${origin.findingId}` : `ck-q-${row.id}`;
  const saving = store.dispatch(CreateQuestion, { dealId, text, askOrigin: origin }, { idempotencyKey });
  await waitForStep(held.entered, 'the refused ask write to start');
  const snapshot = copyRecoveryDisk(kv);
  held.release();
  expectOk(await saving);

  const { store: reopened } = recoveryApp(snapshot);
  await reopened.boot();
  expect(reopened.get().checklists[dealId]).toBeUndefined();
  const [operation] = reopened.interruptedOps();
  expect(operation.input).toMatchObject({ askOrigin: origin });
  const questionsWithText = () => Object.values(reopened.get().questions).filter((question) => question.text === text);
  if (screen === 'linked finding') {
    reopened.services.ai.checklist = async () => fail({ kind: 'failed', message: 'The checklist is unavailable' });
    expect((await reopened.retryOp(operation.id))?.ok).toBe(false);
    expect(questionsWithText()).toEqual([]);
    reopened.services.ai.checklist = async () => ok([{ ...row, id: insurance.id }]);
    expect((await reopened.retryOp(operation.id))?.ok).toBe(false);
    expect(questionsWithText()).toEqual([]);
  }
  reopened.services.ai.checklist = async () => ok([row]);
  const retried = await reopened.retryOp(operation.id);
  expect(retried, 'retry should return a result').toBeDefined();
  expectOk(retried!);
  expect(questionsWithText()).toMatchObject([{ linkedFinding: row.findingId }]);
  expect(questionsWithText()[0].linkedItem?.id).toBe(origin.itemId ?? undefined);
});
