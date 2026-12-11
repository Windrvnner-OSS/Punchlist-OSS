import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions, type State } from '../../src/app/state';
import { SetResponse } from '../../src/app/commands/questions';
import { createFileGrants } from '../../src/host/fileGrants';
import { val } from '../backend/reviewKit';
import { emptyDeal, largeDeal, make, operations, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const WAITING = 120;
type Peer = ReturnType<typeof createCatalogSession>;
type Page = { items: { input: unknown }[]; pages: number; previewId: string };

const csvOf = (lines: string[]) =>
  new TextEncoder().encode(['No.,Question,Submitted by,Response', ...lines].join('\n'));
const answeredRows = (questions: { n: number; text: string }[]) =>
  csvOf(questions.map(({ n, text }) => `${n},"${text}",Counsel,Sent.`));

/** An outside caller stages the file; the host takes its grant once and reads only the staged bytes. */
function previewStaged(peer: Peer, dealId: string, bytes: Uint8Array, page?: number) {
  const grants = createFileGrants();
  const staged = val(grants.stage({ name: 'Counsel questions.csv', bytes }));
  if (!('fileGrant' in staged)) throw new Error('The spreadsheet was not staged completely');
  return peer.dispatch(
    { name: 'PreviewQaImport', input: { dealId, ...(page ? { page } : {}) }, fileGrant: staged.fileGrant },
    grants.take,
  );
}

async function previewPage(peer: Peer, dealId: string, bytes: Uint8Array, page?: number) {
  const preview = await previewStaged(peer, dealId, bytes, page);
  if (!preview.ok || preview.value.kind !== 'action') throw new Error(JSON.stringify(preview));
  return preview.value.data as Page & Record<string, unknown>;
}

/** The reviewed rows of every page of the preview, which a hosted caller sends back with the apply. */
async function reviewed(peer: Peer, dealId: string, bytes: Uint8Array) {
  const first = await previewPage(peer, dealId, bytes);
  const rows = [...first.items.map(({ input }) => input)];
  for (let page = 2; page <= first.pages; page++) {
    rows.push(...(await previewPage(peer, dealId, bytes, page)).items.map(({ input }) => input));
  }
  return { first, rows, previewId: first.previewId };
}

async function apply(peer: Peer, input: Record<string, unknown>) {
  const pending = await peer.dispatch({ name: 'ApplyQaImport', input });
  if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
  return peer.confirm(pending.value.receipt, { kind: 'approve' });
}

it('previews 120 waiting rows and imports 1,880 from a staged spreadsheet', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const questions = dealQuestions(store.get(), dealId);
  const state = store.get();
  const conflicts = Object.fromEntries(questions.slice(0, WAITING).map((question) => [
    question.id, { kind: 'question' as const, id: question.id, dealId, versions: [] },
  ]));
  (store as unknown as { set(state: State): void }).set({ ...state, conflicts });
  const peer = createCatalogSession(store);
  const before = operations(store);
  const durable = await repo.list('question', dealId);
  const bytes = answeredRows(questions);
  const { first, rows, previewId } = await reviewed(peer, dealId, bytes);
  expect(first).toMatchObject({
    waiting: WAITING, updated: QUESTIONS - WAITING, total: QUESTIONS, file: 'Counsel questions.csv',
    sheets: ['Sheet1'], proposedByAi: false,
    items: expect.arrayContaining([expect.objectContaining({ outcome: 'waiting', n: 1 })]),
  });
  expect(previewId).toEqual(expect.any(String));
  expect(operations(store)).toBe(before);
  expect(await repo.list('question', dealId)).toEqual(durable);
  const applied = await apply(peer, { dealId, rows, previewId });
  expect(applied).toMatchObject({ ok: true, value: { kind: 'action', data: {
    updated: QUESTIONS - WAITING, undo: { command: 'undo imports', count: QUESTIONS - WAITING },
  } } });
  expect(dealQuestions(store.get(), dealId).filter(({ response }) => response === 'Sent.'))
    .toHaveLength(QUESTIONS - WAITING);
  peer.dispose();
});

it('undoes only the named import, reporting a record it cannot undo because it changed', async () => {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const questions = dealQuestions(store.get(), dealId);
  const peer = createCatalogSession(store);
  const { rows, previewId } = await reviewed(peer, dealId, answeredRows(questions));
  const applied = await apply(peer, { dealId, rows, previewId });
  if (!applied.ok || applied.value.kind !== 'action') throw new Error(JSON.stringify(applied));
  const { undo } = applied.value.data as { undo: { handle: string } };
  const importId = undo.handle;
  const questionId = questions[0].id;
  const change = { dealId, questionId, response: 'Revised' };
  expect(await store.dispatch(SetResponse, change)).toMatchObject({ ok: true });
  const pending = await peer.dispatch({ name: 'UndoLastImport', input: { dealId, importId } });
  if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
  expect(pending.value).toMatchObject({ impact: { changed: 1, items: expect.arrayContaining([
    expect.objectContaining({ questionId, outcome: 'changed-since' }),
  ]) } });
  const second = questions[1];
  expect(await store.dispatch(SetResponse, {
    dealId, questionId: second.id, response: 'Edited after approval was requested',
  })).toMatchObject({ ok: true });
  expect(await peer.confirm(pending.value.receipt, { kind: 'approve' })).toMatchObject({
    ok: false, error: {
      kind: 'conflict',
      recordId: second.id,
      message: 'Not undone: “Import Q&A log” still stands because “Q2” changed since.',
    },
  });
  expect(store.get().questions[second.id].response).toBe('Edited after approval was requested');
  const refreshed = await peer.dispatch({ name: 'UndoLastImport', input: { dealId, importId } });
  if (!refreshed.ok || refreshed.value.kind !== 'confirmation') throw new Error(JSON.stringify(refreshed));
  expect(await peer.confirm(refreshed.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  expect(store.get().questions[questionId].response).toBe('Revised');
  expect(store.get().questions[second.id].response).toBe('Edited after approval was requested');
  expect(store.get().questions[questions[2].id].response).toBe('');
  expect(await apply(peer, { dealId, rows, previewId })).toMatchObject({ ok: true });
  const old = await peer.dispatch({ name: 'UndoLastImport', input: { dealId, importId } });
  expect(old).toMatchObject({ ok: false, error: { message: 'The last import changed. Review it again' } });
  peer.dispose();
});

it('refuses an apply whose rows differ from the preview they name', async () => {
  const app = make();
  const dealId = await emptyDeal(app);
  const peer = createCatalogSession(app.store);
  const { rows, previewId } = await reviewed(peer, dealId, csvOf(['1,"Confirm the signed copy.",Counsel,']));
  const changed = rows.map((row) => ({ ...(row as object), text: 'Confirm the marked copy.' }));
  const pending = await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: changed, previewId } });
  expect(pending).toMatchObject({
    ok: false, error: { message: 'The import source or choices changed. Preview it again' },
  });
  expect(dealQuestions(app.store.get(), dealId)).toEqual([]);
  peer.dispose();
});
