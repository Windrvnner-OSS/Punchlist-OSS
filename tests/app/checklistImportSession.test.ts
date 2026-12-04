// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import * as checklistActions from '../../src/app/actions/checklistImport';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { ChecklistImportSession } from '../../src/app/checklistImportSession';
import { importKey, initializeKeptImports, keptImport, keptImportsReady, saveImport } from '../../src/app/keptImports';
import { readImportBytes } from '../../src/app/transfer';
import { BringInList } from '../../src/app/commands/checklist';
import { listId } from '../../src/domain/checklist';
import { fail, ok } from '../../src/domain/result';
import { checklistSpreadsheet, keepChecklistTable } from '../fixtures/checklistSpreadsheet';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { ELSEWHERE } from '../adapters/memRepo';
import { holdRecoveryWrite, recoveryApp } from './recoveryKit';

const key = importKey.checklist();
let app: ReturnType<typeof recoveryApp>;
const sessions: ChecklistImportSession[] = [];
beforeEach(async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
  app = recoveryApp();
  await app.store.boot();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  app.store.closing();
  await app.repo.close();
});
function open(initial: ConstructorParameters<typeof ChecklistImportSession>[1] = {}) {
  app.store.ui({ firmChecklist: { step: 'import' } });
  const session = new ChecklistImportSession(app.store, initial);
  sessions.push(session);
  void session.start();
  return session;
}

it('keeps draft wording choices when identical offers become saved approvals (#56)', async () => {
  const questions = portfolioQuestions().slice(0, 2_000);
  const offers = questions.slice(0, 120).map((text, at) => ({
    at, text: `${text} Include supporting records.`,
  }));
  const destination = { layer: 'technology' as const, name: 'Wind' };
  const id = listId(destination.layer, destination.name);
  expect((await app.store.dispatch(BringInList, {
    list: { ...destination, items: questions.map((text) => ({ text })), file: 'Prior requests.csv', fileDate: '' },
  })).ok).toBe(true);
  app.store.services.ai.readList = async ({ lines }) => ok({
    lines: lines.map((_, index) => ({ n: index + 1, k: 'item' })),
  });
  app.store.services.ai.reword = async () => ok(offers);

  const draft = open();
  draft.setLayer(destination.layer);
  draft.setName(destination.name);
  draft.setAskReword(true);
  draft.setAskSame(false);
  draft.setPaste(questions.join('\n'));
  await draft.pasted();
  await draft.next();
  expect(draft.view.listReview.review?.rewords).toHaveLength(120);
  draft.flipReword(0);
  draft.flipReword(0);
  draft.flipReword(1);
  draft.backToList();
  draft.close();

  const replacement = open({ ...destination, fresh: true });
  replacement.setAskReword(true);
  replacement.setAskSame(false);
  replacement.setPaste(questions.join('\n'));
  await replacement.pasted();
  await replacement.next();
  replacement.setAllWording(true);
  await replacement.bringIn();
  expect(app.store.get().firmList[id].items).toHaveLength(2_000);

  const reopened = open();
  await reopened.next();
  expect(reopened.view.listReview.review?.rewords[0]).toMatchObject({ text: offers[0].text });
  expect(reopened.view.listReview.useReword.has(0)).toBe(false);
  expect(reopened.view.listReview.useReword).toEqual(new Set([1]));
  await reopened.bringIn();
  const saved = app.store.get().firmList[id].items;
  expect(saved).toHaveLength(2_000);
  expect(saved[0]).toEqual({ text: questions[0] });
  expect(saved[1]).toEqual({ text: offers[1].text, was: questions[1] });
});

async function reviewPortfolio() {
  const { ai } = app.store.services;
  const requests = portfolioQuestions();
  ai.readList = async ({ lines }) => ok({
    lines: lines.slice(0, -1).map((_, index) => ({ n: index + 1, k: index ? 'item' : 'section' })),
  });
  ai.reword = async () => ok([{ at: 0, text: 'Provide the executed EPC contract and all amendments.' }]);
  ai.sameMeaning = async () => ok({ pairs: [{ a: 0, b: requests.length - 1, inAgainst: false, why: '' }] });
  const session = open();
  const paste = ['Portfolio due diligence', ...requests].join('\n');
  session.setPaste(paste);
  expect(keptImport(key)?.paste).toBe(paste);
  await session.pasted();
  expect(session.view.source.tied?.count.left).toBe(1);
  session.flipBringIn(requests.length + 1);
  expect(session.view.source.prepared?.count).toBe(2376);
  await session.next();
  session.flipRemove(requests.length - 1);
  session.flipReword(0);
  session.backToList();
  expect(session.view.step).toBe('read');
  await session.next();
  expect(session.view.listReview.counts).toMatchObject({ items: 2375, removed: 1, reworded: 1 });
  session.close();
  const reopened = open();
  expect(reopened.view.step).toBe('review');
  expect(reopened.view.listReview.remove.has(2375)).toBe(true);
  return reopened;
}

it('refuses a queued Import when an earlier write changes the reviewed list (#56)', async () => {
  const id = listId('broad', '');
  const list = { layer: 'broad' as const, name: '', file: 'Prior requests.csv', fileDate: '' };
  const items = [{ text: 'Provide the original grid connection agreement.' }];
  expect((await app.store.dispatch(BringInList, { list: { ...list, items } })).ok).toBe(true);
  const session = await reviewPortfolio();
  const updated = [{ text: 'Provide the executed amendment to the grid connection agreement.' }];
  const held = holdRecoveryWrite(app, (tx) => tx.writes.some((write) => write.kind === 'firmList'));
  const first = app.store.dispatch(BringInList, { list: { ...list, items: updated } });
  await held.entered;
  const queued = session.bringIn();
  held.release();
  expect((await first).ok).toBe(true);
  await queued;
  expect(app.store.get().firmList[id].items[0]).toEqual(updated[0]);
  expect(app.store.get().firmList[id].items).toHaveLength(1);
  expect(session.view.work.error).toContain('The list changed');
  expect(keptImport(key)).toBeDefined();
});

it.each(['unchanged', 'changed', 'locked'])('checks a repeat import without writing a version (%s)', async (state) => {
  const changed = state !== 'unchanged';
  const questions = portfolioQuestions().slice(0, 2_000);
  const id = listId('broad', '');
  expect((await app.store.dispatch(BringInList, {
    list: { layer: 'broad', name: '', items: questions.map((text) => ({ text })), file: '', fileDate: '' },
  })).ok).toBe(true);
  const saved = app.store.get().firmList[id];
  app.store.services.ai.readList = async ({ lines }) => ok({
    lines: lines.map((_, index) => ({ n: index + 1, k: 'item' })),
  });
  const review = open();
  review.setAskReword(false);
  review.setAskSame(false);
  review.setPaste(questions.join('\n'));
  await review.pasted();
  await review.next();
  const updated = 'Provide the executed amendment to the grid connection agreement.';
  const priorFiles = new Set(app.saved.shared.list());
  if (changed) {
    const items = [{ text: updated }, ...saved.items.slice(1)];
    app.repo.peer.change('firmList', id, { ...saved, items, rev: saved.rev + 1 }, ELSEWHERE);
  }
  const lockedFile = state === 'locked' && app.saved.shared.list().find((file) => !priorFiles.has(file));
  const read = app.saved.shared.read.bind(app.saved.shared);
  const readSpy = vi.spyOn(app.saved.shared, 'read').mockImplementation((file) => {
    if (file === lockedFile) throw Object.assign(new Error('Locked by another process'), { code: 'EBUSY' });
    return read(file);
  });
  const localWrite = vi.spyOn(app.saved.local, 'write');
  try { await review.bringIn(); }
  finally { readSpy.mockRestore(); }
  if (state === 'locked') expect(review.view.work.error).toContain('can’t be opened');
  expect(localWrite.mock.calls.some(([file]) => file === 'ops.json')).toBe(false);
  expect(!!keptImport(key)).toBe(changed);
  await app.store.refreshSync();
  expect(app.store.get().firmList[id].items[0].text).toBe(changed ? updated : questions[0]);
  expect(app.store.get().firmList[id].rev).toBe(saved.rev + Number(changed));
});

it('brings in the restored review, holds the draft until the write, and offers Undo All', async () => {
  const session = await reviewPortfolio();
  const held = holdRecoveryWrite(app, (tx) => tx.writes.some((write) => write.kind === 'firmList'));
  const before = keptImport(key);
  const pending = session.bringIn();
  await held.entered;
  session.close();
  expect(app.store.get().ui.firmChecklist?.step).toBe('import');
  expect(keptImport(key)).toEqual(before);
  held.release();
  await pending;
  const state = app.store.get();
  expect(state.ui.firmChecklist?.step).toBe('lists');
  expect(keptImport(key)).toBeUndefined();
  const list = state.firmList[listId('broad', '')];
  expect(list.items).toHaveLength(2375);
  expect(list.items[0]).toMatchObject({ text: 'Provide the executed EPC contract and all amendments.' });
  const undo = state.ui.toasts.find((toast) => toast.action?.label === 'Undo All')?.action;
  expect(undo?.run).toBeTypeOf('function');
  undo?.run?.();
  await vi.waitFor(() => expect(app.store.get().firmList[listId('broad', '')]).toBeUndefined());
});

it('signed out, Bring In is refused quietly and the dialog says why', async () => {
  const session = await reviewPortfolio();
  const signedOut = { ...app.store.get(), signin: { out: true } };
  (app.store as unknown as { set: (state: unknown) => void }).set(signedOut);
  await session.bringIn();
  expect(session.view.work).toEqual({ busy: '', error: `Couldn’t import: ${app.store.readOnly()}` });
  expect(app.store.get().ui.toasts).toEqual([]);
  expect(app.store.get().firmList[listId('broad', '')]).toBeUndefined();
});

it('a Bring In that throws clears busy, says why and keeps the draft', async () => {
  const session = await reviewPortfolio();
  const before = keptImport(key);
  vi.spyOn(app.store, 'dispatch').mockRejectedValue(new Error('The disk is full'));
  await session.bringIn();
  expect(session.view.work).toEqual({ busy: '', error: 'Couldn’t import: The disk is full' });
  expect(keptImport(key)).toEqual(before);
});

it('keeps new typing from a reopened import while its previous instance finishes writing', async () => {
  const first = await reviewPortfolio();
  const held = holdRecoveryWrite(app, (tx) => tx.writes.some((write) => write.kind === 'firmList'));
  const write = first.bringIn();
  await held.entered;
  first.dispose();
  const second = open();
  second.change();
  second.setPaste('  Obtain the signed lender consent.  ');
  try {
    expect(keptImport(key)?.paste).toBe('  Obtain the signed lender consent.  ');
  } finally {
    held.release();
    await write;
  }
  expect(app.store.get().ui.firmChecklist?.step).toBe('lists');
  expect(app.store.get().ui.toasts.some((toast) => toast.action?.label === 'Undo All')).toBe(true);
  second.close();
  const reopened = open();
  reopened.change();
  expect(reopened.view.source.paste).toBe('  Obtain the signed lender consent.  ');
});

it('ignores a retry that ends after the document is replaced with a paste', async () => {
  app.store.services.ai.readList = async () => fail({ kind: 'failed', message: 'Unavailable' });
  app.store.services.sheets = checklistSpreadsheet;
  const session = open();
  const file = new File(['Legal opinion\nTitle report'], 'Lender list.txt');
  await session.loadDropped(file);
  expect(session.view.source.readFailed).toBe('failed');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  app.store.services.ai.readList = async () => {
    await gate;
    return ok({ lines: [{ n: 1, k: 'item' }] });
  };
  const retry = session.readNow();
  session.change();
  session.setPaste('Tax returns');
  release();
  await retry;
  expect(session.view.step).toBe('pick');
  expect(session.view.source.reads).toBeNull();
});

it('detects headings when manually choosing columns in a kept worksheet', async () => {
  app.store.services.ai.readList = async () => fail({ kind: 'failed', message: 'Unavailable' });
  app.store.services.sheets = checklistSpreadsheet;
  const file = new File(['Item,Section\nLegal opinion,Financing\nTitle report,Property'], 'Lender list.ods');
  await keepChecklistTable(app.store, file);
  const session = open();
  await vi.waitFor(() => expect(session.view.source.readFailed).toBe('failed'));
  await session.chooseColumns();
  expect(session.view.step).toBe('columns');
  session.pickColumn('item', null);
  expect(session.view.canNext).toBe(false);
  await session.next();
  expect(session.view.step).toBe('columns');
  session.pickColumn('item', 0);
  expect(session.view.canNext).toBe(true);
  await session.loadDropped(new File(['other'], 'Other.txt'));
  expect(session.view.source.table?.name).toBe('Lender list.ods');
  session.startOver();
  expect(session.view.step).toBe('pick');
  expect(keptImport(key)).toBeUndefined();
});

it.each(['xlsx', 'csv'])('reopens a kept .%s worksheet and rereads its columns', async (extension) => {
  app.store.services.sheets = checklistSpreadsheet;
  app.store.services.ai.readList = async () => fail({ kind: 'failed', message: 'Unavailable' });
  const name = `Portfolio checklist.${extension}`;
  const rows = portfolioQuestions().slice(0, 2_000).map((item) => [item, 'Project agreements']);
  const encoded = await checklistSpreadsheet.write('Sheet1', [['Item', 'Section'], ...rows]);
  if (!encoded.ok) throw new Error(encoded.error.message);
  const loaded = await readImportBytes(app.store, name, encoded.value.bytes);
  if (!loaded.ok) throw new Error(loaded.error.message);
  expect(await saveImport(key, { table: loaded.value })).toBe(true);

  const session = open();
  expect(session.view.source.table?.name).toBe(name);
  await vi.waitFor(() => expect(session.view.source.readFailed).toBe('failed'));
  await session.chooseColumns();
  expect(session.view.step).toBe('columns');
  expect(session.view.source.table?.rows).toEqual(rows);
});

it('reviews 2,000 manually mapped worksheet rows through the action without another model read', async () => {
  app.store.services.sheets = checklistSpreadsheet;
  const readList = vi.fn(async () => fail({ kind: 'failed', message: 'Unavailable' }));
  app.store.services.ai.readList = readList;
  const questions = portfolioQuestions().slice(0, 2_000);
  expect(questions).toHaveLength(2_000);
  const rows = questions.map((item, index) => [index ? '' : 'Financing', 'Unused', item]);
  const encoded = await checklistSpreadsheet.write('Sheet1', [['Section', 'Item', 'Request'], ...rows]);
  if (!encoded.ok) throw new Error(encoded.error.message);
  const loaded = await readImportBytes(app.store, 'Portfolio.ods', encoded.value.bytes, { headerRow: 1 });
  if (!loaded.ok) throw new Error(loaded.error.message);
  expect(await saveImport(key, { table: loaded.value })).toBe(true);

  const session = open();
  await vi.waitFor(() => expect(session.view.source.readFailed).toBe('failed'));
  readList.mockClear();
  await session.chooseColumns();
  session.pickColumn('item', 2);
  session.setAskSame(false);
  session.setAskReword(false);
  const review = vi.spyOn(ReviewChecklistImport, 'run');
  try {
    await session.next();
    expect(review).toHaveBeenCalledOnce();
    expect(session.view.listReview.review?.items).toEqual(questions.map((text) => ({ text, section: 'Financing' })));
    expect(readList).not.toHaveBeenCalled();
  } finally {
    review.mockRestore();
  }
});

it('refuses manual mappings without a valid item column or with unavailable heading columns', async () => {
  const source = { kind: 'file' as const, file: 'Portfolio.ods', columns: ['Item'], rows: [['Corporate records']] };
  const mappings = [
    { item: null, section: null }, { item: 1, section: null }, { item: 0, section: 1 },
    { item: 0, section: null, subsection: 1 },
  ];
  for (const mapping of mappings) {
    const result = await ReviewChecklistImport.run(app.store, {
      layer: 'broad', reading: { source: { ...source, mapping } }, askSame: false, askReword: false,
    });
    expect(result.ok).toBe(false);
  }
});

it('reviews the accepted paste through the action after reopening a draft', async () => {
  const questions = portfolioQuestions().slice(0, 2_000);
  const omitted = '  3. Confirm retention | escrow\\schedule  ';
  const paste = ['Diligence', ...questions, omitted].join('\r\n');
  const readList = vi.fn<NonNullable<typeof app.store.services.ai.readList>>(async () => ok({
    lines: [{ n: 1, k: 'section' }, ...questions.map((_, i) => ({ n: i + 2, k: 'item' as const }))],
  }));
  app.store.services.ai.readList = readList;
  const review = vi.spyOn(ReviewChecklistImport, 'run');
  const session = open();
  session.setAskSame(false);
  session.setAskReword(false);
  session.setPaste(paste);
  await session.pasted();
  session.flipBringIn(2002);
  session.close();

  const reopened = open();
  reopened.setPaste('A draft edit that was never read');
  const prepared = reopened.view.source.prepared?.items;
  await reopened.next();
  expect(review).toHaveBeenCalledOnce();
  expect(review.mock.calls[0][1].reading.source).toEqual({ kind: 'paste', text: paste });
  const expected = [...questions, omitted].map((text) => ({ text, section: 'Diligence' }));
  expect(prepared).toEqual(expected);
  expect(reopened.view.listReview.review?.items).toEqual(expected);
  expect(readList).toHaveBeenCalledTimes(2);
  review.mockRestore();
});

it.each([false, true])('applies original items with a blank suggestion (removed: %s)', async (removeBlank) => {
  const apply = vi.spyOn(checklistActions, 'applyChecklist');
  const session = open();
  const original = 'Provide the operating agreement';
  app.store.services.ai.readList = async () => ok({ lines: [{ n: 1, k: 'item' }, { n: 2, k: 'item' }] });
  app.store.services.ai.reword = async () => ok([{ at: 0, text: '' }, { at: 1, text: 'Provide the signed consent' }]);
  session.setAskSame(false);
  session.setAskReword(true);
  session.setPaste(`${original}\nProvide the consent`);
  await session.pasted();
  await session.next();
  if (removeBlank) {
    session.flipReword(0);
    session.flipRemove(0);
  }
  session.flipReword(1);
  await session.bringIn();
  expect(apply).toHaveBeenCalledOnce();
  expect(apply.mock.calls[0][1]).toMatchObject({
    items: [{ text: original }, { text: 'Provide the consent' }],
    rewords: [{ at: 0, text: '' }, { at: 1, text: 'Provide the signed consent' }],
    remove: removeBlank ? [0] : [],
    useReword: removeBlank ? [0, 1] : [1],
  });
  expect(app.store.get().firmList[listId('broad', '')].items).toEqual([
    ...(removeBlank ? [] : [{ text: original }]),
    { text: 'Provide the signed consent', was: 'Provide the consent' },
  ]);
  apply.mockRestore();
});

it('replays an omitted worksheet row with embedded cell whitespace', async () => {
  app.store.services.sheets = checklistSpreadsheet;
  const questions = portfolioQuestions().slice(0, 2_000);
  const omitted = ['  Counsel\tLead  ', '1. Check the executed lease\nand the amendment  '];
  const rows = [...questions.map((text) => ['Operations', text]), omitted];
  const encoded = await checklistSpreadsheet.write('Sheet1', [['Workstream', 'Item'], ...rows]);
  if (!encoded.ok) throw new Error(encoded.error.message);
  app.store.services.ai.readList = async () => ok({ cells: { item: 2 }, lines: [
    { n: 1, k: 'columns' },
    ...questions.map((_, i) => ({ n: i + 2, k: 'item' as const })),
    { n: 2002, k: 'left' },
  ] });
  const file = new File([encoded.value.bytes.slice().buffer], 'Operations.xlsx');
  await keepChecklistTable(app.store, file);
  const session = open();
  session.setAskSame(false);
  session.setAskReword(false);
  await vi.waitFor(() => expect(session.view.source.reads).toBeTruthy());
  session.flipBringIn(2002);
  const prepared = session.view.source.prepared?.items;
  await session.next();
  expect(session.view.listReview.review?.items).toEqual(prepared);
  expect(session.view.listReview.review?.items).toHaveLength(2001);
  expect(session.view.listReview.review?.items.at(-1)).toEqual({ text: omitted.join('\t') });
});

it('keeps a local review open when the model replies after Back', async () => {
  const questions = portfolioQuestions().slice(0, 2_000);
  const omitted = '  * Check the signed assignment  ';
  const ai = app.store.services.ai;
  ai.readList = async () => ok({ lines: questions.map((_, i) => ({ n: i + 1, k: 'item' })) });
  type Compare = NonNullable<typeof ai.sameMeaning>;
  let finish!: (reply: Awaited<ReturnType<Compare>>) => void;
  const pending = new Promise<Awaited<ReturnType<Compare>>>((resolve) => { finish = resolve; });
  const compare = vi.fn<Compare>(() => pending);
  ai.sameMeaning = compare;
  const session = open();
  session.setAskReword(false);
  session.setAskSame(true);
  session.setPaste([...questions, omitted].join('\n'));
  await session.pasted();

  const earlier = session.next();
  expect(compare).toHaveBeenCalledOnce();
  session.backToList();
  session.flipBringIn(2001);
  session.setAskSame(false);
  await session.next();
  const review = session.view.listReview.review;
  expect(review?.items).toEqual([...questions, omitted].map((text) => ({ text })));
  expect(review?.asked).toEqual({ same: 'off', reword: 'off' });

  finish(ok({ pairs: [{ a: 0, b: 1, inAgainst: false, why: 'Earlier match' }] }));
  await earlier;
  expect(session.view.listReview.review).toBe(review);
  expect(session.view.listReview.remove.size).toBe(0);
  expect(compare).toHaveBeenCalledOnce();
});

it('admits checklist import forms only through the owning window and rejects stale selections and repeated Import',
  async () => {
    const { windowCatalog } = await import('../../src/app/windowCatalog');
    const { createCatalogSession } = await import('../../src/app/dispatchCatalog');
    const { dispatch } = windowCatalog(app.store);
    const openRequest = { name: 'OpenChecklistImport', input: { fresh: false } } as const;
    expect((await createCatalogSession(app.store, { kind: 'desktop' }).dispatch(openRequest)).ok).toBe(false);
    app.store.ui({ firmChecklist: { step: 'import' } });
    app.store.services.ai.readList = async () => ok({ lines: [{ n: 1, k: 'item' }, { n: 2, k: 'left' }] });
    const opened = await dispatch(openRequest);
    if (!opened.ok || opened.value.kind !== 'checklistImportForm') throw new Error('Missing checklist import form');
    const { form } = opened.value;
    await opened.value.ready;
    const use = (change: import('../../src/app/windowChecklistImport').ChecklistIntent) =>
      dispatch({ name: 'ChecklistImport', input: { id: form.id, change } });
    await use({ kind: 'setAskSame', checked: false });
    await use({ kind: 'setAskReword', checked: false });
    await use({ kind: 'setPaste', text: 'Check the lease\nKeep the signed consent' });
    await use({ kind: 'pasted' });
    const version = form.current.version;
    await use({ kind: 'flipBringIn', version, line: 2 });
    expect((await use({ kind: 'flipBringIn', version, line: 2 })).ok).toBe(false);
    await use({ kind: 'next', version: form.current.version });
    const review = form.current.version;
    expect((await use({ kind: 'bringIn', version: review })).ok).toBe(true);
    expect((await use({ kind: 'bringIn', version: review })).ok).toBe(false);
    expect(app.store.get().firmList[listId('broad', '')].items).toEqual([
      { text: 'Check the lease' }, { text: 'Keep the signed consent' },
    ]);
    expect(app.store.get().ui.toasts.at(-1)?.action?.label).toBe('Undo All');
  });

it('refuses a file-picker result from a replaced checklist pick step', async () => {
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  const { dispatch } = windowCatalog(app.store);
  app.store.ui({ firmChecklist: { step: 'import' } });
  app.store.services.ai.readList = async () => ok({ lines: [{ n: 1, k: 'item' }] });
  const opened = await dispatch({ name: 'OpenChecklistImport', input: { fresh: false } });
  if (!opened.ok || opened.value.kind !== 'checklistImportForm') throw new Error('Missing checklist import form');
  const { form } = opened.value;
  const version = form.current.version;
  const use = (change: import('../../src/app/windowChecklistImport').ChecklistIntent) =>
    dispatch({ name: 'ChecklistImport', input: { id: form.id, change } });
  await use({ kind: 'setPaste', text: 'Accepted paste' });
  await use({ kind: 'pasted' });
  const file = new File(['Overtaken selection'], 'Earlier selection.txt');
  expect((await use({ kind: 'load', file, version })).ok).toBe(false);
  expect(form.current.version).toBeGreaterThan(version);
  expect(form.current.view.source.text?.raw).toBe('Accepted paste');
});
