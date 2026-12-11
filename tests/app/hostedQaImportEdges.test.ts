import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, test, vi } from 'vitest';
import type { AcceptedMatch } from '../../src/domain/qaMatch';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetQuestionsStatus } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { readJournalOperation } from '../../src/app/operationControls';
import { dealQuestions } from '../../src/app/state';
import { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { seedCatalogPortfolio, withCatalogHost } from '../host/dispatchCatalogFixture';
import { emptyDeal, largeDeal, make, operations } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const newRows = (count: number) => Array.from({ length: count }, (_, index) => ({
  n: index + 1, text: `Has the lender signed waiver ${index + 1}?`, askedBy: 'Lender A', received: '', workstream: '',
  priority: '' as const, response: '', respondedBy: '', responded: '', status: '' as const,
}));

test('an import confirmation refuses once a conflict is resolved, and writes nothing', async () => {
  let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = seeded;
    await store.loadDeal(dealId);
    const conflicts = Object.values(store.get().conflicts).filter(({ kind }) => kind === 'question');
    expect(conflicts.length).toBeGreaterThanOrEqual(100);
    const peer = createCatalogSession(store);
    const pending = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: newRows(50) } }));
    if (pending.kind !== 'confirmation') throw new Error('Expected import confirmation');
    const [conflict] = conflicts;
    const resolving = resultValue(await peer.dispatch({
      name: 'ResolveConflict', input: { dealId, recordId: conflict.id, keep: conflict.versions[0].id },
    }));
    if (resolving.kind !== 'confirmation') throw new Error('Expected conflict confirmation');
    resultValue(await peer.confirm(resolving.receipt, { kind: 'approve' }));
    const before = dealQuestions(store.get(), dealId).length;
    await expect(peer.confirm(pending.receipt, { kind: 'approve' })).resolves.toMatchObject({ ok: false });
    expect(dealQuestions(store.get(), dealId)).toHaveLength(before);
    expect(dealQuestions(store.get(), dealId).some(({ text }) => text.startsWith('Has the lender signed waiver')))
      .toBe(false);
    peer.dispose();
  }, async (options) => { seeded = await seedCatalogPortfolio(options); });
});

test('retrying an interrupted hosted undo asks for a new approval and writes nothing', async () => {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const peer = createCatalogSession(store);
  const importing = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: newRows(100) } }));
  if (importing.kind !== 'confirmation') throw new Error('Expected import confirmation');
  resultValue(await peer.confirm(importing.receipt, { kind: 'approve' }));
  const undoing = resultValue(await peer.dispatch({ name: 'UndoLastImport', input: { dealId } }));
  if (undoing.kind !== 'confirmation') throw new Error('Expected undo confirmation');
  const transact = store.services.repo.transaction.bind(store.services.repo);
  const refuse = vi.spyOn(store.services.repo, 'transaction').mockImplementation(async (tx) =>
    tx.writes.some(({ kind }) => kind === 'tombstone')
      ? { ok: false, error: { kind: 'storageFull', message: 'Folder full' } } : transact(tx));
  try {
    await expect(peer.confirm(undoing.receipt, { kind: 'approve' }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  } finally {
    refuse.mockRestore();
  }
  const [interrupted] = store.interruptedOps();
  expect(interrupted.input).toMatchObject({ dealId, confirmationRequired: true });
  const writes = vi.spyOn(store.services.repo, 'transaction');
  const ops = operations(store);
  try {
    await expect(peer.dispatch({ name: 'Retry', input: { opId: interrupted.id } })).resolves.toMatchObject({
      ok: false, error: { message: 'This action needs a new confirmation' },
    });
    expect(writes).not.toHaveBeenCalled();
    expect(operations(store)).toBe(ops);
    expect(dealQuestions(store.get(), dealId).filter((question: Question) => question.askedBy === 'Lender A'))
      .toHaveLength(100);
  } finally {
    writes.mockRestore();
    peer.dispose();
  }
});

// #1774: A write refused after the approval stays in the journal like any failed write, and nothing is lost.
test('an undo refused after another PC changed the import entry writes nothing and stays listed', async () => {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const peer = createCatalogSession(store);
  const importing = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: newRows(100) } }));
  if (importing.kind !== 'confirmation') throw new Error('Expected import confirmation');
  resultValue(await peer.confirm(importing.receipt, { kind: 'approve' }));
  const undoing = resultValue(await peer.dispatch({ name: 'UndoLastImport', input: { dealId } }));
  if (undoing.kind !== 'confirmation') throw new Error('Expected undo confirmation');
  const [imported] = Object.values(store.get().ops).filter(({ command }) => command === 'ImportQuestions').slice(-1);
  const durable = resultValue(await readJournalOperation(store.services.repo, imported.id));
  resultValue(await store.services.repo.transaction({
    writes: [{ kind: 'op', id: imported.id, data: durable!.operation, expectedRev: durable!.revision }],
  }));
  const before = dealQuestions(store.get(), dealId);
  await expect(peer.confirm(undoing.receipt, { kind: 'approve' })).resolves.toMatchObject({
    ok: false, error: { kind: 'conflict', recordId: imported.id },
  });
  expect(dealQuestions(store.get(), dealId)).toEqual(before);
  const [failed] = store.interruptedOps();
  expect(failed).toMatchObject({ command: 'UndoLastImport', state: 'failed' });
  await expect(peer.dispatch({ name: 'Retry', input: { opId: failed.id } })).resolves.toMatchObject({
    ok: false, error: { message: 'This action needs a new confirmation' },
  });
  peer.dispose();
});

test('preserves the failed Undo plan when all imported questions change after preview', async () => {
  const fixture = make();
  const { store } = fixture;
  const dealId = await emptyDeal(fixture, 'Proseware');
  const peer = createCatalogSession(store);
  const importing = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: newRows(2) } }));
  if (importing.kind !== 'confirmation') throw new Error('Expected import confirmation');
  resultValue(await peer.confirm(importing.receipt, { kind: 'approve' }));
  const undoing = resultValue(await peer.dispatch({ name: 'UndoLastImport', input: { dealId } }));
  if (undoing.kind !== 'confirmation') throw new Error('Expected undo confirmation');
  const questions = dealQuestions(store.get(), dealId);
  resultValue(await store.dispatch(SetQuestionsStatus, {
    dealId, set: questions.map(({ id }) => ({ questionId: id, status: 'closed' as const })),
  }));
  const before = dealQuestions(store.get(), dealId);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const message = 'Not undone: “Import Q&A log” still stands because “Q1”, “Q2” changed since.';
    expect(await peer.confirm(undoing.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'conflict', message },
    });
    expect(notes.map(({ text }) => text)).toContain(message);
    expect(dealQuestions(store.get(), dealId)).toEqual(before);
  } finally {
    installErrorNotes(undefined);
    peer.dispose();
  }
});

test('accepts only the selected sender when 2,000 rows include repeated display lines', async () => {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const peer = createCatalogSession(store);
  const existing = dealQuestions(store.get(), dealId);
  const rows = newRows(existing.length).map((row, index) => ({
    ...row, n: existing[index].n, text: existing[index].text, askedBy: existing[index].askedBy, line: index + 2,
  }));
  expect(rows).toHaveLength(2_000);
  const text = 'Has the borrower delivered the signed compliance certificate?';
  const destinations = ['Lender A', 'Lender B'].map((askedBy) => ({ ...rows[0], n: null, text, askedBy }));
  const seeded = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows: destinations } }));
  if (seeded.kind !== 'confirmation') throw new Error('Expected seed confirmation');
  resultValue(await peer.confirm(seeded.receipt, { kind: 'approve' }));
  const [first, second] = dealQuestions(store.get(), dealId).slice(-2);
  rows[0] = { ...rows[0], ...destinations[0], n: first.n, text: text.toUpperCase(), response: 'From the first.' };
  rows[1] = { ...rows[0], n: second.n, askedBy: second.askedBy, response: 'From the second.' };

  const previewRequest = (input: object) => peer.dispatch({
    name: 'PreviewQaImport', input: { dealId, rows, list: 'suggestions', ...input },
  });
  const preview = async (input: object) => {
    const result = resultValue(await previewRequest(input));
    if (result.kind !== 'action') throw new Error('Expected import preview');
    return result.data as { previewId: string; items: AcceptedMatch[] };
  };
  const original = await preview({});
  expect(original.items.map(({ questionId }) => questionId)).toEqual([first.id, second.id]);
  const accepted = [{ rowHandle: original.items[1].rowHandle, questionId: second.id }];
  const chosen = await preview({ accepted });
  const before = store.get();
  const apply = (input: object) => peer.dispatch({
    name: 'ApplyQaImport', input: { dealId, rows, accepted, ...input },
  });
  await expect(apply({ previewId: original.previewId })).resolves.toMatchObject({ ok: false });
  const changed = rows.map((row, index) => index === 0 ? { ...row, response: 'Another file.' } : row);
  await expect(apply({})).resolves.toMatchObject({ ok: false });
  const invalid = { ok: false, error: { message: expect.stringContaining('accepted match') } };
  const write = (input: object) => store.dispatch(ImportQuestions, { dealId, rows, accepted, ...input });
  await expect(write({ rows: changed })).resolves.toMatchObject(invalid);
  await expect(write({ accepted: [...accepted, ...accepted] })).resolves.toMatchObject(invalid);
  await expect(write({ accepted: [{ ...accepted[0], questionId: first.id }] })).resolves.toMatchObject(invalid);
  await expect(write({ accepted: [{ questionId: second.id }] })).resolves.toMatchObject({ ok: false });
  expect(store.get().questions).toEqual(before.questions);
  expect(store.get().ops).toEqual(before.ops);

  const pending = resultValue(await apply({ previewId: chosen.previewId }));
  if (pending.kind !== 'confirmation') throw new Error('Expected import confirmation');
  resultValue(await peer.confirm(pending.receipt, { kind: 'approve' }));
  expect(store.get().questions[first.id]).toEqual(first);
  expect(store.get().questions[second.id]).toMatchObject({ askedBy: second.askedBy, response: 'From the second.' });
  expect(dealQuestions(store.get(), dealId)).toContainEqual(expect.objectContaining({
    askedBy: first.askedBy, response: 'From the first.',
  }));
  peer.dispose();
});
