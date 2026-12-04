// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { CreateFinding, DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { initializeKeptImports, keptImportsReady } from '../../src/app/keptImports';
import { dealFindings } from '../../src/app/state';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import type { IssuesIntent } from '../../src/app/windowIssuesImport';
import { ok } from '../../src/domain/result';
import { holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

let app: ReturnType<typeof recoveryApp>;
beforeEach(async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
  app = recoveryApp();
});
afterEach(async () => {
  retireWindowCatalog(app.store);
  app.store.closing();
  await app.repo.close();
});

async function open(dealId: string) {
  const { dispatch } = windowCatalog(app.store);
  const result = await dispatch({ name: 'MountIssuesImport', input: { dealId, fresh: false } });
  if (!result.ok || result.value.kind !== 'issuesImportForm') throw new Error('Missing issues-list import form');
  const { form } = result.value;
  return {
    form,
    use: (change: IssuesIntent) => dispatch({ name: 'IssuesImport', input: { id: form.id, change } }),
  };
}

it('retains kept points on reopen and refuses a stale or repeated issues-list submission', async () => {
  const dealId = await recoveryDeal(app);
  const { dispatch } = windowCatalog(app.store);
  const issueRead = vi.fn(async () => ok({ points: [
    { n: '1', title: 'First point', text: 'First point', workstream: 'Legal' },
    { n: '2', title: 'Second point', text: 'Second point', workstream: 'Legal', same: { point: 0 } },
  ] }));
  app.store.services.ai.issuesList = issueRead;
  const entry = { name: 'OpenIssuesImport', input: { dealId } } as const;
  expect((await createCatalogSession(app.store, { kind: 'desktop' }).dispatch(entry)).ok).toBe(false);
  expect((await dispatch(entry)).ok).toBe(true);
  const first = await open(dealId);
  const { pick } = first.form.current.view;
  await first.use({ kind: 'setPaste', text: 'An issues list', pick });
  await first.use({ kind: 'readPaste', pick });
  const before = first.form.current.version;
  await first.use({ kind: 'keep', version: before, at: 1, checked: true });
  const file = new File(['Earlier issues list'], 'Stale list.txt');
  expect((await first.use({ kind: 'readFile', file, pick })).ok).toBe(false);
  expect(issueRead).toHaveBeenCalledOnce();
  expect((await dispatch(entry)).ok).toBe(true);
  expect(first.form.current.view.kept.has(1)).toBe(true);
  expect((await first.use({ kind: 'submit', version: before })).ok).toBe(false);
  expect((await first.use({ kind: 'close' })).ok).toBe(true);
  await dispatch(entry);
  const reopened = await open(dealId);
  expect(reopened.form.current.view.kept.has(1)).toBe(true);
  expect(issueRead).toHaveBeenCalledOnce();
  const version = reopened.form.current.version;
  expect((await reopened.use({ kind: 'submit', version })).ok).toBe(true);
  expect((await reopened.use({ kind: 'submit', version })).ok).toBe(false);
  expect(dealFindings(app.store.get(), dealId)).toHaveLength(2);
});


it('refuses a displayed join that changes while Import is queued', async () => {
  const dealId = await recoveryDeal(app);
  const store = app.store;
  const created = await store.dispatch(CreateFinding, { dealId, title: 'Existing finding', workstream: 'Legal' });
  expect(created.ok).toBe(true);
  const findingId = dealFindings(store.get(), dealId)[0].id;
  store.services.ai.issuesList = async () => ok({ points: [{
    n: '1', title: 'Joined point', text: 'Joined point', workstream: 'Legal', same: { finding: findingId },
  }] });
  const { dispatch } = windowCatalog(store);
  await dispatch({ name: 'OpenIssuesImport', input: { dealId } });
  const { form, use } = await open(dealId);
  const { pick } = form.current.view;
  await use({ kind: 'setPaste', text: 'An issues list', pick });
  await use({ kind: 'readPaste', pick });
  expect(form.current.view.review?.raised.map((point) => point.words)).toEqual(['Existing finding']);
  const held = holdRecoveryWrite(app, (tx) => operationWrite(tx, 'DeleteFinding', 'succeeded'));
  const deleting = store.dispatch(DeleteFinding, { dealId, findingId });
  await held.entered;
  const importing = use({ kind: 'submit', version: form.current.version });
  held.release();
  expect((await deleting).ok).toBe(true);
  expect((await importing).ok).toBe(false);
  expect(dealFindings(store.get(), dealId)).toEqual([]);
  expect(form.current.view.review?.fresh.map(({ point }) => point.n)).toEqual(['1']);
});

it('refuses a queued issues-list submit after its catalog retires', async () => {
  const dealId = await recoveryDeal(app);
  const { store } = app;
  await store.dispatch(CreateFinding, { dealId, title: 'Existing finding', workstream: 'Legal' });
  const { id: findingId } = dealFindings(store.get(), dealId)[0];
  store.services.ai.issuesList = async () => ok({ points: [{
    n: '1', title: 'Joined point', text: 'Joined point', workstream: 'Legal', same: { finding: findingId },
  }] });
  await windowCatalog(store).dispatch({ name: 'OpenIssuesImport', input: { dealId } });
  const { form, use } = await open(dealId);
  const { pick } = form.current.view;
  await use({ kind: 'setPaste', text: 'An issues list', pick });
  await use({ kind: 'readPaste', pick });
  const held = holdRecoveryWrite(app, (tx) => operationWrite(tx, 'EditFinding', 'succeeded'));
  const editing = store.dispatch(EditFinding, {
    dealId, findingId, title: 'Existing finding', workstream: 'Legal', body: ['An unrelated note'],
  });
  await held.entered;
  const importing = use({ kind: 'submit', version: form.current.version });
  retireWindowCatalog(store);
  held.release();
  expect((await editing).ok).toBe(true);
  expect((await importing).ok).toBe(false);
  expect(dealFindings(store.get(), dealId)[0].onLists ?? []).toEqual([]);
});

it('reads the latest app-held paste even when Next came from the previous render', async () => {
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const attach = vi.spyOn(store.services.docs, 'attach');
  store.services.ai.issuesList = async () => ok({ points: [] });
  await windowCatalog(store).dispatch({ name: 'OpenIssuesImport', input: { dealId } });
  const { form, use } = await open(dealId);
  const { pick } = form.current.view;
  const editing = use({ kind: 'setPaste', text: 'Latest wording', pick });
  await use({ kind: 'readPaste', pick });
  await editing;
  const file = attach.mock.calls[0][1];
  expect(new TextDecoder().decode(file.bytes)).toBe('Latest wording');
});
