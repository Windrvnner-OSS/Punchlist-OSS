// @vitest-environment node
import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileAtPath } from '../../src/backend/importFile';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions, type State } from '../../src/app/state';
import { SetResponse } from '../../src/app/commands/questions';
import { ok } from '../../src/domain/result';
import { emptyDeal, largeDeal, make, operations, QUESTIONS } from './dealKit';

const path = '/sibling/Counsel questions.csv';
const WAITING = 120;

async function workbook() {
  let csv = '';
  const app = make({ fs: { readPath: async (at) => {
    expect(at).toBe(path);
    return ok({ name: 'Counsel questions.csv', bytes: new TextEncoder().encode(csv) });
  } } });
  const dealId = await largeDeal(app);
  const questions = dealQuestions(app.store.get(), dealId);
  csv = ['No.,Question,Submitted by,Response', ...questions.map(({ n, text }) =>
    `${n},"${text}",Counsel,Sent.`)].join('\n');
  return { ...app, dealId, questions };
}

async function siblingWorkbook(root: string) {
  const made = make({ fs: { readPath: readFileAtPath } });
  const dealId = await largeDeal(made);
  const questions = dealQuestions(made.store.get(), dealId);
  const rows = ['No.,Question,Submitted by,Response', ...questions.map(({ n, text }) =>
    `${n},"${text}",Counsel,Sent.`)];
  const sibling = join(root, 'sibling');
  mkdirSync(sibling);
  const path = join(sibling, 'Counsel questions.csv');
  writeFileSync(path, rows.join('\n'));
  return { ...made, dealId, questions, path };
}

it('previews 120 waiting rows and imports 1,880 from a sibling spreadsheet', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'punchlist-qa-catalog-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { store, dealId, questions, repo, path } = await siblingWorkbook(root);
  const state = store.get();
  const conflicts = Object.fromEntries(questions.slice(0, WAITING).map((question) => [
    question.id, { kind: 'question' as const, id: question.id, dealId, versions: [] },
  ]));
  (store as unknown as { set(state: State): void }).set({ ...state, conflicts });
  const peer = createCatalogSession(store, { kind: 'outside' });
  const before = operations(store);
  const durable = await repo.list('question', dealId);
  const preview = await peer.dispatch({ name: 'PreviewQaImport', input: { dealId, path } });
  expect(preview).toMatchObject({ ok: true, value: { kind: 'action', data: {
    waiting: WAITING, updated: QUESTIONS - WAITING, total: QUESTIONS,
    sheets: ['Sheet1'], proposedByAi: false,
    items: expect.arrayContaining([expect.objectContaining({ outcome: 'waiting', n: 1 })]),
  } } });
  if (!preview.ok || preview.value.kind !== 'action') throw new Error(JSON.stringify(preview));
  const { previewId } = preview.value.data as { previewId: string };
  expect(previewId).toEqual(expect.any(String));
  expect(operations(store)).toBe(before);
  expect(await repo.list('question', dealId)).toEqual(durable);
  const pending = await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, path, previewId } });
  if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
  const applied = await peer.confirm(pending.value.receipt, { kind: 'approve' });
  expect(applied).toMatchObject({ ok: true, value: { kind: 'action', data: {
    updated: QUESTIONS - WAITING, undo: { command: 'undo imports', count: QUESTIONS - WAITING },
  } } });
  expect(dealQuestions(store.get(), dealId).filter(({ response }) => response === 'Sent.'))
    .toHaveLength(QUESTIONS - WAITING);
  peer.dispose();
}, 120_000);

it('undoes only the named import, reporting a record it cannot undo because it changed', async () => {
  const { store, dealId, questions } = await workbook();
  const peer = createCatalogSession(store, { kind: 'outside' });
  const apply = async () => {
    const pending = await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, path } });
    if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
    return peer.confirm(pending.value.receipt, { kind: 'approve' });
  };
  const applied = await apply();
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
  expect(await peer.confirm(pending.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  expect(store.get().questions[questionId].response).toBe('Revised');
  expect(store.get().questions[questions[1].id].response).toBe('');
  expect(await apply()).toMatchObject({ ok: true });
  const old = await peer.dispatch({ name: 'UndoLastImport', input: { dealId, importId } });
  expect(old).toMatchObject({ ok: false, error: { message: 'The last import changed. Review it again' } });
  peer.dispose();
}, 120_000);

it('refuses an apply when the file changes after preview', async () => {
  let bytes = new TextEncoder().encode('Question\nConfirm the signed copy.');
  const app = make({ fs: { readPath: async () => ok({ name: 'Questions.csv', bytes }) } });
  const dealId = await emptyDeal(app);
  const peer = createCatalogSession(app.store, { kind: 'outside' });
  const preview = await peer.dispatch({ name: 'PreviewQaImport', input: { dealId, path } });
  if (!preview.ok || preview.value.kind !== 'action') throw new Error(JSON.stringify(preview));
  const { previewId } = preview.value.data as { previewId: string };
  bytes = new TextEncoder().encode('Question\nConfirm the marked copy.');
  expect(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, path, previewId } }))
    .toMatchObject({ ok: false, error: { message: 'The import source or choices changed. Preview it again' } });
  expect(dealQuestions(app.store.get(), dealId)).toEqual([]);
  peer.dispose();
});
