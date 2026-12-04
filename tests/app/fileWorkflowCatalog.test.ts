// @vitest-environment node
import { beforeAll, expect, it } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { EditDeal } from '../../src/app/commands/deals';
import { patchDealForm, type DealForm } from '../../src/app/dealFolders';
import { createDealFromForm } from '../../src/app/dealSetup';
import { importKey, keptImport } from '../../src/app/keptImports';
import { initializeKeptText } from '../../src/app/keptText';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { deferred } from '../desktop/hostLifecycleHarness';
import { keepChecklistTable } from '../fixtures/checklistSpreadsheet';
import type { Store } from '../../src/app/store';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('requires a new duplicate review when the form changes during the room lookup', async () => {
  const app = recoveryApp();
  await recoveryDeal(app);
  const { store } = app;
  const form = { name: 'Alder', counterparty: 'Northwind', kinds: {}, folders: [], busy: false, error: '' };
  await createDealFromForm(store, form);
  await createDealFromForm(store, { ...form, name: 'Birch' });
  const waiting = { ...form, folders: [{ path: 'D:/VDR', label: 'VDR', files: 1, size: '1 KB' }] };
  const draft = await openDealForm(store, waiting);
  const started = deferred<void>();
  type RoomReply = Awaited<ReturnType<NonNullable<typeof store.services.docs.sameRoom>>>;
  const reply = deferred<RoomReply>();
  store.services.docs.sameRoom = () => { started.resolve(); return reply.promise; };
  const catalog = windowCatalog(store);
  const request = catalog.dispatch({ name: 'SubmitDealFolders', input: { draft, typed: '' } });
  await started.promise;
  patchDealForm(store, { name: 'Birch' });
  reply.resolve(ok([]));
  const result = await request;
  if (result.ok && result.value.kind === 'confirmation') {
    await catalog.confirm(result.value.receipt, { kind: 'approve' });
  }
  expect(Object.values(store.get().deals).filter(({ name }) => name === 'Project Birch')).toHaveLength(1);
  expect(store.get().ui.newDeal).toMatchObject({ name: 'Birch', busy: false });
  expect(store.get().ui.newDeal?.twinReceipt).toBeUndefined();
});

beforeAll(() => initializeKeptText(new MemoryLocal()));

async function openDealForm(store: Store, form: DealForm) {
  store.ui({ newDeal: form });
  const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
  const draft = new NewDealDraftSession(false, () => {}, store);
  draft.open(form);
  return draft;
}

it('does not apply a returning folder scan to a retired window form', async () => {
  const app = recoveryApp();
  await recoveryDeal(app);
  const { store } = app;
  const form = { name: 'Alder', kinds: {}, folders: [], busy: false, error: '' };
  const draft = await openDealForm(store, form);
  const started = deferred<void>();
  const reply = deferred<Awaited<ReturnType<typeof store.services.docs.scanFolder>>>();
  store.services.docs.scanFolder = () => { started.resolve(); return reply.promise; };
  const pending = windowCatalog(store).dispatch({ name: 'ScanDealFolder', input: { draft, path: 'D:/VDR' } });
  await started.promise;
  retireWindowCatalog(store);
  reply.resolve(ok({ files: 1, size: '1 KB' }));
  await pending;
  expect(store.get().ui.newDeal?.folders).toEqual([]);
});

async function mountedQa() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const catalog = windowCatalog(store);
  await catalog.dispatch({ name: 'SelectQaImport', input: { dealId } });
  const opened = resultValue(await catalog.dispatch({ name: 'OpenQaImport', input: { dealId, fresh: true } }));
  if (opened.kind !== 'qaImportForm') throw new Error('Expected an import form');
  const { form } = opened;
  const send = (change: unknown) => catalog.dispatch({
    name: 'QaImportForm', input: { id: form.id, change },
  } as Parameters<typeof catalog.dispatch>[0]);
  const file = new File(['Question,Response\nWhen is closing?,Soon'], 'Questions.csv');
  resultValue(await send({ kind: 'load', file, version: form.current.version }));
  return { store, dealId, form, send };
}

it.each(['heading input', 'deal publication'])('keeps heading text after a %s from the same render', async (first) => {
  const { store, dealId, form, send } = await mountedQa();
  const source = form.current.view.headingSource;
  if (first === 'heading input') resultValue(await send({ kind: 'heading', text: '0', source }));
  else await store.dispatch(EditDeal, { dealId, name: 'New deal name' });
  await send({ kind: 'heading', text: '00', source });
  expect(form.current.view.heading?.text).toBe('00');
  expect(keptImport(importKey.qa(dealId))?.headingDraft).toMatchObject({ text: '00' });
});

it('refuses a fresh Q&A submit retired before its first durable write', async () => {
  const { store, form, send } = await mountedQa();
  const pending = send({ kind: 'submit', version: form.current.version });
  retireWindowCatalog(store);
  await expect(pending).resolves.toMatchObject({ ok: false });
  expect(Object.keys(store.get().questions)).toHaveLength(0);
});

async function mountedChecklist() {
  const { store } = recoveryApp();
  await store.boot();
  const file = new File(['Section,Item\nSection,Item\nLegal,First request'], 'Requests.csv');
  await keepChecklistTable(store, file);
  store.services.ai.readList = async () => ok({ cells: { item: 2 }, lines: [
    { n: 1, k: 'columns' }, { n: 2, k: 'item' }, { n: 3, k: 'item' },
  ] });
  store.ui({ firmChecklist: { step: 'import' } });
  const catalog = windowCatalog(store);
  const opened = resultValue(await catalog.dispatch({ name: 'OpenChecklistImport', input: { fresh: false } }));
  if (opened.kind !== 'checklistImportForm') throw new Error('Expected a checklist import form');
  await opened.ready;
  const { form } = opened;
  const send = (change: unknown) => catalog.dispatch({
    name: 'ChecklistImport', input: { id: form.id, change },
  } as Parameters<typeof catalog.dispatch>[0]);
  resultValue(await send({ kind: 'chooseColumns', version: form.current.version }));
  return { store, form, send };
}

it('keeps later checklist heading text after a same-sheet reread', async () => {
  const { form, send } = await mountedChecklist();
  expect(form.current.view.heading?.text).toBe('1');
  const source = form.current.view.headingSource;
  resultValue(await send({ kind: 'heading', source, text: '2' }));
  await send({ kind: 'heading', source, text: '00' });
  expect(form.current.view.heading?.text).toBe('00');
});

it('refuses a checklist submit retired before its first durable write', async () => {
  const { store, form, send } = await mountedChecklist();
  resultValue(await send({ kind: 'setAskSame', checked: false }));
  resultValue(await send({ kind: 'setAskReword', checked: false }));
  resultValue(await send({ kind: 'next', version: form.current.version }));
  expect(form.current.view.canBringIn).toBe(true);
  const before = await store.services.repo.list('firmList');
  const pending = send({ kind: 'bringIn', version: form.current.version });
  retireWindowCatalog(store);
  await pending;
  expect(await store.services.repo.list('firmList')).toEqual(before);
});

it('acknowledges a shelf drop without replaying it over a kept checklist', async () => {
  const { form, send } = await mountedChecklist();
  const kept = form.current.view.source.table?.name;
  const file = new File(['An unrelated checklist'], 'Unrelated.txt');
  expect((await send({ kind: 'loadDropped', file })).ok).toBe(true);
  expect(form.current.view.source.table?.name).toBe(kept);
});
