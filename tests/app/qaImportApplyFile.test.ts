import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// An outside caller applies a Q&A log by staging the file, as it previews it: the host reads the rows itself.
import { expect, it, vi } from 'vitest';
import { DeleteQuestion } from '../../src/app/commands/questions';
import { render } from '../../src/cli/output';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { hostedIntakeRequired } from '../../src/app/intakeFile';
import { dealQuestions, type State } from '../../src/app/state';
import { ok } from '../../src/domain/result';
import { emptyDeal, largeDeal, make, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

type Peer = ReturnType<typeof createCatalogSession>;

const csvOf = (lines: string[]) =>
  new TextEncoder().encode(['No.,Question,Submitted by,Response,Source note', ...lines].join('\n'));
const staged = (bytes: Uint8Array) => ({
  name: 'Counsel questions.csv',
  arrayBuffer: async () => bytes.slice().buffer,
});

function previewId(peer: Peer, dealId: string, bytes: Uint8Array) {
  return peer.dispatch({ name: 'PreviewQaImport', input: { dealId }, fileGrant: 'staged' }, () => ok(staged(bytes)));
}

function applyStaged(peer: Peer, input: Record<string, unknown>, bytes: Uint8Array) {
  return peer.dispatch({ name: 'ApplyQaImport', input, fileGrant: 'staged' }, () => ok(staged(bytes)));
}

async function approveStaged(peer: Peer, dealId: string, bytes: Uint8Array) {
  const pending = await applyStaged(peer, { dealId }, bytes);
  if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
  return peer.confirm(pending.value.receipt, { kind: 'approve' });
}

async function undoImport(peer: Peer, dealId: string, importId: string) {
  const undo = await peer.dispatch({ name: 'UndoLastImport', input: { dealId, importId } });
  if (!undo.ok || undo.value.kind !== 'confirmation') throw new Error(JSON.stringify(undo));
  expect(await peer.confirm(undo.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
}

function holdQuestions(store: ReturnType<typeof make>['store'], dealId: string, ids: string[]) {
  const conflicts = Object.fromEntries(ids.map((id) => [id, { kind: 'question' as const, id, dealId, versions: [] }]));
  (store as unknown as { set(state: State): void }).set({ ...store.get(), conflicts });
  return conflicts;
}

it('an apply with a file grant and no rows needs the file; one with rows needs none', () => {
  const grant = { fileGrant: 'staged' };
  expect(hostedIntakeRequired({ name: 'ApplyQaImport', input: { dealId: 'd' }, ...grant })).toBe(true);
  expect(hostedIntakeRequired({ name: 'ApplyQaImport', input: { dealId: 'd', rows: [] }, ...grant })).toBe(false);
});

it('applies a staged Q&A log without the caller re-sending its rows, and refuses it unstaged', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const questions = dealQuestions(made.store.get(), dealId);
  const bytes = csvOf(questions.map(({ n, text }) => `${n},"${text}",Counsel,Sent.`));
  const peer = createCatalogSession(made.store);
  const unstaged = await peer.dispatch({ name: 'ApplyQaImport', input: { dealId } });
  expect(unstaged).toMatchObject({ ok: false, error: { message: expect.stringContaining('stage the file first') } });
  const applied = await approveStaged(peer, dealId, bytes);
  expect(applied).toMatchObject({ ok: true, value: { kind: 'action', data: {
    updated: QUESTIONS, undo: { command: 'undo imports', count: QUESTIONS },
  } } });
  const sent = dealQuestions(made.store.get(), dealId).filter(({ response }) => response === 'Sent.');
  expect(sent).toHaveLength(QUESTIONS);
  peer.dispose();
});

it('reports every row of a mixed import in text and JSON against the committed revisions', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const { store } = made;
  const [first, restored, waiting, ...others] = dealQuestions(store.get(), dealId);
  expect(await store.dispatch(DeleteQuestion, { dealId, questionId: restored.id })).toMatchObject({ ok: true });
  const conflicts = holdQuestions(store, dealId, [waiting.id, ...others.slice(1, 101).map(({ id }) => id)]);
  const bytes = csvOf([
    `${first.n},"${first.text}",Counsel,Delivered.,  See appendix  `,
    `${restored.n},"${restored.text}",Counsel,,`,
    '7000,"Has the regulator approved the transfer?",Counsel,,',
    ',,,,Orphan note',
    `${waiting.n},"${waiting.text}",Counsel,Must wait.,`,
    ...others.slice(0, -2).map(({ n, text }) => `${n},"${text}",Counsel,,`),
  ]);
  const peer = createCatalogSession(store);
  const applied = await approveStaged(peer, dealId, bytes);
  const { text, code } = render('import questions', null, applied, 'json');
  const { data } = JSON.parse(text);
  expect(code).toBe(0);
  expect(data).toMatchObject({ created: 1, restored: 1, updated: 1, undo: { count: 3, handle: data.opId } });
  expect(data.rows).toHaveLength(QUESTIONS);
  expect(new Set(data.rows.map((row: { rowHandle: string }) => row.rowHandle)).size).toBe(QUESTIONS);
  const committed = store.get();
  const added = dealQuestions(committed, dealId).at(-1)!;
  expect(data.rows.slice(0, 5)).toMatchObject([
    {
      line: 2, outcome: 'updated', questionId: first.id, n: first.n, rev: committed.questions[first.id].rev,
      changes: expect.arrayContaining([{ n: first.n, field: 'Response', from: '', to: 'Delivered.' }]),
      importedColumns: [{ heading: 'Source note', value: '  See appendix  ' }],
    },
    { line: 3, outcome: 'restored', questionId: restored.id, n: restored.n, rev: committed.questions[restored.id].rev },
    {
      line: 4, outcome: 'new', questionId: added.id, n: QUESTIONS + 1, rev: added.rev,
      importedCells: { number: '7000' },
    },
    {
      line: 5, outcome: 'skipped', reason: 'No question text',
      cells: [{ heading: 'Source note', value: 'Orphan note' }],
    },
    {
      line: 6, outcome: 'waiting', questionId: waiting.id, rev: waiting.rev, changes: [],
      reason: 'Unresolved question conflict',
    },
  ]);
  expect(data.rows.slice(5)).toMatchObject(others.slice(0, -2).map(({ id, n, rev }, index) => ({
    line: index + 7, questionId: id, n, rev, outcome: conflicts[id] ? 'waiting' : 'unchanged',
  })));
  expect(committed.ops[data.opId].results).toMatchObject({
    [`question/${first.id}`]: { rev: committed.questions[first.id].rev },
    [`question/${restored.id}`]: { rev: committed.questions[restored.id].rev },
    [`question/${added.id}`]: { rev: added.rev },
  });
  const shown = JSON.parse(render('import questions', null, applied, 'text').text);
  expect(shown.rows[0]).toMatchObject({
    rowHandle: data.rows[0].rowHandle, line: 2, questionId: first.id, n: first.n,
    rev: committed.questions[first.id].rev, outcome: 'updated',
    changes: expect.arrayContaining([{ n: first.n, field: 'Response', from: '', to: 'Delivered.' }]),
  });
  expect(shown).toEqual(data);
  await undoImport(peer, dealId, data.undo.handle);
  expect(store.get().questions[first.id]).toMatchObject({ response: first.response });
  expect(store.get().questions[first.id].importedColumns).toEqual(first.importedColumns);
  expect(store.get().questions[restored.id]).toBeUndefined();
  expect(store.get().questions[added.id]).toBeUndefined();
  peer.dispose();
});

it('refuses a staged apply whose file differs from the preview it names', async () => {
  const app = make();
  const dealId = await emptyDeal(app);
  const peer = createCatalogSession(app.store);
  const first = await previewId(peer, dealId, csvOf(['1,"Confirm the signed copy.",Counsel,']));
  if (!first.ok || first.value.kind !== 'action') throw new Error(JSON.stringify(first));
  const { previewId: identity } = first.value.data as { previewId: string };
  const other = csvOf(['1,"Confirm the marked copy.",Counsel,']);
  expect(await applyStaged(peer, { dealId, previewId: identity }, other)).toMatchObject({
    ok: false, error: { message: 'The import source or choices changed. Preview it again' },
  });
  expect(dealQuestions(app.store.get(), dealId)).toEqual([]);
  peer.dispose();
});

it('adopting a log takes the staged file, as an import does, so it works from the command line', async () => {
  const grant = { fileGrant: 'staged' };
  const input = { dealId: 'd', path: 'C:\\Deal\\log.csv' };
  expect(hostedIntakeRequired({ name: 'KeepImportedLog', input, ...grant })).toBe(true);
  const made = make();
  const dealId = await emptyDeal(made);
  const peer = createCatalogSession(made.store);
  const bytes = csvOf(['1,"Confirm the signed copy.",Counsel,']);
  const request = { name: 'KeepImportedLog', input: { dealId, path: 'C:\\Deal\\Counsel questions.csv' }, ...grant };
  const adopted = await peer.dispatch(request, () => ok(staged(bytes)));
  // the typed path is kept and the file is read from the grant; this store has no log folder to keep it in
  expect(adopted).toMatchObject({ ok: false, error: { message: 'This file cannot be kept as the deal’s Q&A log' } });
  peer.dispose();
});
