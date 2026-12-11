import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import type { AcceptedMatch } from '../../src/domain/qaMatch';
import { ok, resultValue } from '../../src/domain/result';
import { largeDeal, make, operations, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

async function hostedImport() {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const existing = dealQuestions(store.get(), dealId);
  const rows = existing.slice(0, 1000).map((question, index) => ({
    n: question.n,
    text: index === 999 ? 'Has the lender signed the waiver?' : question.text,
    askedBy: question.askedBy,
    received: '',
    workstream: '',
    priority: '' as const,
    response: index < 125 ? 'Delivered.' : '',
    respondedBy: '',
    responded: '',
    status: '' as const,
  }));
  const peer = createCatalogSession(store);
  const open = async (accepted: AcceptedMatch[] = [], previewId?: string) => {
    const result = resultValue(await peer.dispatch({
      name: 'ApplyQaImport', input: { dealId, rows, accepted, previewId },
    }));
    expect(result).toMatchObject({ kind: 'confirmation', stage: 'approve' });
    if (result.kind !== 'confirmation') throw new Error('Expected import confirmation');
    return result;
  };
  return { store, dealId, peer, existing, rows, open };
}

test('approves a hosted import once with the first page and full counts', async () => {
  const { store, dealId, peer, open, existing } = await hostedImport();
  const before = operations(store);
  const pending = await open();
  expect(pending.impact).toMatchObject({ created: 1, updated: 125, restored: 0, page: 1, total: 1000 });
  expect(pending.impact).toHaveProperty('items.length', 25);
  expect(pending.affected).toHaveLength(126);
  expect(pending.affected).toContainEqual({
    kind: 'question', id: existing[0].id, rev: existing[0].rev, label: existing[0].text,
  });
  expect(operations(store)).toBe(before);
  const approved = await peer.confirm(pending.receipt, { kind: 'approve' });
  expect(approved).toMatchObject({
    ok: true, value: { kind: 'action', data: { created: 1, updated: 125, opId: expect.any(String) } },
  });
  expect(dealQuestions(store.get(), dealId).at(-1)).toMatchObject({ n: QUESTIONS + 1 });
  expect(store.get().questions[existing[0].id].response).toBe('Delivered.');
  expect(await peer.confirm(pending.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
  peer.dispose();
});

test('canceling a hosted import writes no questions or operation', async () => {
  const { store, peer, open } = await hostedImport();
  const before = store.get();
  const { receipt } = await open();
  expect(await peer.confirm(receipt, { kind: 'cancel' })).toEqual({ ok: true, value: { kind: 'canceled' } });
  expect(store.get().questions).toEqual(before.questions);
  expect(store.get().ops).toEqual(before.ops);
  peer.dispose();
});

test('accepting a suggestion replaces the earlier import confirmation', async () => {
  const { store, dealId, peer, open, rows, existing } = await hostedImport();
  rows[0] = { ...rows[0], text: rows[0].text.toUpperCase() };
  const old = await open();
  const preview = async (accepted: AcceptedMatch[] = []) => {
    const result = resultValue(await peer.dispatch({
      name: 'PreviewQaImport', input: { dealId, rows, accepted, list: 'suggestions' },
    }));
    if (result.kind !== 'action') throw new Error('Expected import preview');
    return result.data as { previewId: string; items: AcceptedMatch[] };
  };
  const [{ rowHandle, questionId }] = (await preview()).items;
  const accepted = [{ rowHandle, questionId }];
  const latest = await open(accepted, (await preview(accepted)).previewId);
  const before = store.get();
  expect(await peer.confirm(old.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
  expect(store.get().ops).toEqual(before.ops);
  expect(await peer.confirm(latest.receipt, { kind: 'approve' })).toMatchObject({
    ok: true, value: { kind: 'action', data: { created: 1, updated: 125 } },
  });
  expect(store.get().questions[existing[0].id].text).toBe(rows[0].text);
  peer.dispose();
});

test.each(['matched question', 'numbering'] as const)('a hosted import refuses a changed %s', async (change) => {
  const { store, dealId, peer, open, existing } = await hostedImport();
  const { receipt } = await open();
  if (change === 'numbering') {
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the next draw date.' }));
  } else {
    resultValue(await store.dispatch(EditQuestionField, {
      dealId, questionId: existing[500].id, field: 'workstream', value: 'Technical',
    }));
  }
  const before = store.get();
  expect(await peer.confirm(receipt, { kind: 'approve' })).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(store.get().questions).toEqual(before.questions);
  expect(store.get().ops).toEqual(before.ops);
  peer.dispose();
});

test('previews every undo outcome, cancels without writing and restores only untouched questions', async () => {
  const { store, dealId, peer, existing, open } = await hostedImport();
  const importReceipt = (await open()).receipt;
  const applied = resultValue(await peer.confirm(importReceipt, { kind: 'approve' }));
  if (applied.kind !== 'action') throw new Error('Expected import result');
  const { undo: importUndo } = applied.data as { undo: { handle: string } };
  resultValue(await store.dispatch(EditQuestionField, {
    dealId, questionId: existing[0].id, field: 'workstream', value: 'Technical',
  }));
  const before = store.get();
  const preview = (page: number) => peer.dispatch({ name: 'PreviewUndoLastImport', input: { dealId, page } });
  expect(await preview(1)).toMatchObject({
    ok: true, value: { kind: 'action', data: {
      total: 126, page: 1, pages: 6, items: [
        { n: 1, outcome: 'changed-since' }, ...Array.from({ length: 24 }, () => expect.any(Object)),
      ],
    } },
  });
  expect(await preview(6)).toMatchObject({
    ok: true, value: { kind: 'action', data: { items: [{ n: 2001, outcome: 'to-deleted' }] } },
  });
  const undo = async () => {
    const request = { name: 'UndoLastImport', input: { dealId, importId: importUndo.handle } };
    const value = resultValue(await peer.dispatch(request));
    if (value.kind !== 'confirmation') throw new Error('Expected undo confirmation');
    return value;
  };
  resultValue(await peer.confirm((await undo()).receipt, { kind: 'cancel' }));
  expect(store.get().questions).toEqual(before.questions);
  expect(store.get().ops).toEqual(before.ops);
  const pending = await undo();
  expect(pending.impact).toMatchObject({ total: 126, page: 1, removed: 1, restored: 124, changed: 1 });
  resultValue(await peer.confirm(pending.receipt, { kind: 'approve' }));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS);
  expect(store.get().questions[existing[0].id]).toMatchObject({ workstream: 'Technical', response: 'Delivered.' });
  expect(store.get().questions[existing[1].id].response).toBe('');
  peer.dispose();
});

test('lists the settled questions left out of the close, with the reason for each', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const questions = dealQuestions(store.get(), dealId).slice(0, 130);
  const settled = { id: 'facility-agreement', text: 'Executed facility agreement', docs: [] };
  const orphan = { id: 'side-letter', text: 'Side letter', docs: [] };
  const source = { docId: 'facility', doc: 'Facility Agreement.pdf', loc: 'p. 2' };
  const itemOf = (index: number) => (index < 125 ? settled : orphan).id;
  resultValue(await repo.transaction({
    writes: questions.map((question, index) => ({
      kind: 'question', id: question.id, expectedRev: question.rev,
      data: { ...question, linkedItem: { id: itemOf(index) } },
    })),
  }));
  await store.retryDeal(dealId);
  store.services.ai.checklist = async () => ok([
    { ...settled, result: 'satisfied', sources: [source] }, { ...orphan, result: 'satisfied', sources: [] },
  ]);
  const peer = createCatalogSession(store);
  const preview = resultValue(await peer.dispatch({ name: 'PreviewCloseSettledQuestions', input: { dealId } }));
  if (preview.kind !== 'action') throw new Error('Expected the preview rows');
  expect(preview.data).toMatchObject({
    total: 125, out: { total: 5, page: 1, pages: 1, items: questions.slice(125).map((question) => ({
      questionId: question.id, n: question.n, text: question.text, why: 'Its document is no longer here',
    })) },
  });
  peer.dispose();
});

test('lists the reasons settled questions will close and refuses stale checklist evidence', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const questions = dealQuestions(store.get(), dealId).slice(0, 125);
  const item = { id: 'facility-agreement', text: 'Executed facility agreement', docs: [] };
  const source = { docId: 'facility', doc: 'Facility Agreement.pdf', loc: 'p. 2' };
  resultValue(await repo.transaction({
    writes: questions.map((question) => ({
      kind: 'question', id: question.id, expectedRev: question.rev, data: { ...question, linkedItem: { id: item.id } },
    })),
  }));
  await store.retryDeal(dealId);
  const checklist = (result: 'satisfied' | 'gap') => {
    store.services.ai.checklist = async () => ok([{ ...item, result, sources: [source] }]);
  };
  checklist('satisfied');
  const peer = createCatalogSession(store);
  expect(await peer.dispatch({ name: 'PreviewCloseSettledQuestions', input: { dealId, page: 5 } })).toMatchObject({
    ok: true, value: { kind: 'action', data: { total: 125, page: 5, pages: 5, items: expect.arrayContaining([
      {
        questionId: questions[124].id, n: 125, text: questions[124].text,
        item: item.text, where: 'Facility Agreement.pdf, p. 2',
      },
    ]) } },
  });
  const request = {
    name: 'CloseSettledQuestions', input: { dealId, questionIds: questions.map(({ id }) => id) },
  };
  const pending = async () => {
    const value = resultValue(await peer.dispatch(request));
    if (value.kind !== 'confirmation') throw new Error('Expected close confirmation');
    return value;
  };
  const { receipt } = await pending();
  checklist('gap');
  const before = store.get().questions;
  expect(await peer.confirm(receipt, { kind: 'approve' })).toMatchObject({ ok: false });
  expect(store.get().questions).toEqual(before);
  checklist('satisfied');
  resultValue(await peer.confirm((await pending()).receipt, { kind: 'approve' }));
  expect(questions.map(({ id }) => store.get().questions[id].status)).toEqual(Array(125).fill('closed'));
  peer.dispose();
});
