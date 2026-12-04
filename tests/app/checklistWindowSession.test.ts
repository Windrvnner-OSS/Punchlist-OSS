// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { initializeKeptImports, keptImportsReady } from '../../src/app/keptImports';
import { listId } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';

let app: ReturnType<typeof recoveryApp>;
beforeEach(async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
  app = recoveryApp();
  await app.store.boot();
});
afterEach(async () => {
  app.store.closing();
  await app.repo.close();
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
