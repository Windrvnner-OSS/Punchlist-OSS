// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { initializeKeptImports, keptImportsReady } from '../../src/app/keptImports';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import type { ChecklistIntent } from '../../src/app/windowChecklistImport';
import { ok } from '../../src/domain/result';
import { keepChecklistTable } from '../fixtures/checklistSpreadsheet';
import { recoveryApp } from './recoveryKit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';

const app = recoveryApp();
afterEach(async () => {
  retireWindowCatalog(app.store);
  app.store.closing();
  await app.repo.close();
});

it('reviews and maps a real kept workbook through physical omitted and final rows', async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
  await app.store.boot();
  const profile = mkdtempSync(join(tmpdir(), 'punchlist-checklist-workbook-'));
  try {
    const sheets = libreOfficeSheets(libreOfficeConverter({ profile, soffice: '/usr/bin/soffice' }));
    app.store.services.sheets = sheets;
    const workbook = await sheets.write('Requests', [
      ['Section', 'Item'],
      ['Diligence', 'First request'],
      [],
      ['Legal', 'Explicitly omitted request'],
      ['Finance', 'Final request'],
    ]);
    if (!workbook.ok) throw new Error(workbook.error.message);
    const file = new File([workbook.value.bytes.slice().buffer], 'Requests.xlsx');
    await keepChecklistTable(app.store, file);
    app.store.services.ai.readList = async () => ok({ cells: { item: 2 }, lines: [
      { n: 1, k: 'columns' }, { n: 2, k: 'item' }, { n: 3, k: 'left' }, { n: 4, k: 'item' },
    ] });
    app.store.ui({ firmChecklist: { step: 'import' } });
    const { dispatch } = windowCatalog(app.store);
    const opened = await dispatch({ name: 'OpenChecklistImport', input: { fresh: false } });
    if (!opened.ok || opened.value.kind !== 'checklistImportForm') throw new Error('Missing workbook import form');
    const { form } = opened.value;
    await opened.value.ready;
    const use = (change: ChecklistIntent) =>
      dispatch({ name: 'ChecklistImport', input: { id: form.id, change } });
    const { source } = form.current.view;
    expect(source.table?.lines).toEqual([2, 4, 5]);
    expect(source.tiedBase?.left).toEqual([3]);
    expect(source.omissions).toEqual([{ line: 4, position: 3, text: 'Legal | Explicitly omitted request' }]);
    expect(source.preview.map(({ text }) => text)).toEqual(['First request', 'Final request']);
    await use({ kind: 'flipBringIn', version: form.current.version, line: 4 });
    expect(form.current.view.source.preview.map(({ text }) => text)).toEqual([
      'First request', 'Legal\tExplicitly omitted request', 'Final request',
    ]);
    await use({ kind: 'chooseColumns', version: form.current.version });
    const mapped = form.current.version;
    await use({ kind: 'pickColumn', version: mapped, column: 'section', value: null });
    expect((await use({ kind: 'pickColumn', version: mapped, column: 'section', value: 0 })).ok).toBe(false);
    await use({ kind: 'pickColumn', version: form.current.version, column: 'section', value: 0 });
    expect(form.current.view.source.preview).toEqual([
      { section: 'Diligence', text: 'First request' },
      { section: 'Legal', text: 'Explicitly omitted request' },
      { section: 'Finance', text: 'Final request' },
    ]);
    await use({ kind: 'setAskSame', checked: false });
    await use({ kind: 'setAskReword', checked: false });
    const { tableVersion } = form.current.view;
    expect((await use({ kind: 'next', version: form.current.version })).ok).toBe(true);
    expect(form.current.view.step).toBe('review');
    expect((await use({ kind: 'sheet', tableVersion, sheet: 'Requests' })).ok).toBe(false);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}, 30_000);

