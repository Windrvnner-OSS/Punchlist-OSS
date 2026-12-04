// @vitest-environment node
import fs, { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SetResponse } from '../../src/app/commands/questions';
import { keepImportedLog, logOf } from '../../src/app/qaLog';
import { readImportFile } from '../../src/app/transfer';
import { resultValue } from '../../src/domain/result';
import { asideFixtureName } from '../backend/qaLogWorkingFiles';
import { windowCatalog } from '../../src/app/windowCatalog';
import type { KeptLogDialog } from '../../src/app/windowKeptLog';
import { deferred, processTimeout } from '../desktop/hostLifecycleHarness';
import { QUESTIONS, SHEET, workbookPortfolio, writeSource, type WorkbookFixture } from './fileWorkflowWorkbookFixture';

const LAST_RESPONSE = 'The lender confirmed the final item.';

it('updates the linked workbook in place with the saved worksheet, formula and pre-update archive', async () => {
  await workbookPortfolio(async (fixture) => {
    const { store, dealId, file, output, converter, dispatch, questions, snapshot } = fixture;
    const source = await writeSource(fixture, () => {});
    const table = resultValue(await readImportFile(store, file, { sheet: SHEET, headerRow: 2 }));
    const beforeSheet = await converter.sheets!(file, false, true);
    expect(beforeSheet[1].grid[2][5]).toBe('=LEN(B3)');
    expect(table.rows).toHaveLength(QUESTIONS);
    expect(table.lastRow).toBe(QUESTIONS + 2);
    resultValue(await keepImportedLog(store, dealId, { ...table, path: file, make: true }));
    expect(logOf(store, dealId)).toMatchObject({ sheet: SHEET, headerRow: 2, mapping: table.mapping });
    const questionId = questions.at(-1)!.id;
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: LAST_RESPONSE }));
    const before = await snapshot();
    const lock = path.join(output, `.~lock.${path.basename(file)}#`);
    writeFileSync(lock, ',Lender,host,01.12.2026 10:00,file:///profile;');
    const locked = resultValue(await dispatch({ name: 'UpdateQaLog', input: { dealId } }));
    expect(locked).toMatchObject({ data: { kind: 'retrying' } });
    expect(readFileSync(file)).toEqual(source);
    expect(await snapshot()).toEqual(before);
    const action = store.get().ui.toasts.at(-1)?.action;
    expect(action?.label).toBe('Retry Now');
    unlinkSync(lock);
    const outcome = resultValue(await dispatch({ name: 'RunNotice', input: { intentId: action!.intentId } }));
    expect(outcome).toMatchObject({ kind: 'action', data: { kind: 'updated', path: file } });
    const archived = path.join(output, '01. Archive');
    const archives = readdirSync(archived);
    expect(archives).toHaveLength(1);
    expect(path.extname(archives[0])).toBe('.xlsx');
    expect(readFileSync(path.join(archived, archives[0]))).toEqual(source);
    const afterSheet = await converter.sheets!(file, false, true);
    expect(afterSheet[0]).toEqual(beforeSheet[0]);
    expect(afterSheet[1].grid[2][5]).toBe('=LEN(B3)');
    expect(afterSheet[1].grid.slice(0, -1)).toEqual(beforeSheet[1].grid.slice(0, -1));
    expect(afterSheet[1].grid).toHaveLength(QUESTIONS + 2);
    const last = afterSheet[1].grid.at(-1)!;
    expect(last.slice(0, 3)).toEqual([String(QUESTIONS), questions.at(-1)!.text, LAST_RESPONSE]);
    expect(last[4]).toBe('Keep this note');
    expect((await snapshot()).filter(({ conflict }) => conflict)).toEqual(before.filter(({ conflict }) => conflict));
  });
}, processTimeout);


const SHARED_QUESTION = 'Provide the signed cap table.';

async function ambiguousKeptLog(fixture: WorkbookFixture) {
  const { store, dealId, file, output } = fixture;
  const duplicate = (rows: (string | number)[][]) => {
    rows[99] = ['', SHARED_QUESTION, '', 'Open', ''];
    rows[899] = ['', SHARED_QUESTION, 'Earlier answer', 'Open', ''];
  };
  const base = await writeSource(fixture, duplicate);
  const table = resultValue(await readImportFile(store, file, { sheet: SHEET, headerRow: 2 }));
  resultValue(await keepImportedLog(store, dealId, { ...table, path: file, make: true }));
  const archive = path.join(output, '01. Archive');
  mkdirSync(archive, { recursive: true });
  const archived = path.join(archive, 'Portfolio Q&A 2026-11-17 1000.xlsx');
  writeFileSync(archived, base);
  const saved = await writeSource(fixture, (rows) => {
    duplicate(rows);
    rows[899][2] = 'Kept lender answer';
  });
  const aside = path.join(output, asideFixtureName(path.basename(file), { base }));
  writeFileSync(aside, saved);
  writeFileSync(file, base);
  return { base, saved, aside, archive };
}

it.each(['cancel', 'place'] as const)('settles real kept-row placement by %s', async (finish) => {
  await workbookPortfolio(async (fixture) => {
    const { store, dealId, file, dispatch, snapshot, before } = fixture;
    const { base, saved, aside, archive } = await ambiguousKeptLog(fixture);
    const archives = readdirSync(archive);
    const catalog = windowCatalog(store);
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: never) => {
      const value = stat(file, options);
      if (file === aside) value.ctimeMs -= 120_000;
      return value;
    }) as typeof fs.statSync);
    try {
      const opened = deferred<KeptLogDialog>();
      const stop = store.subscribe(() => {
        const dialog = store.get().ui.dialog;
        if (dialog?.kind === 'placeKept') opened.resolve(dialog);
      });
      const update = dispatch({ name: 'UpdateQaLog', input: { dealId } });
      const dialog = await Promise.race([opened.promise, update.then(() => null)]);
      stop();
      if (!dialog) throw new Error('Expected the kept-row placement receipt');
      try {
        expect(dialog.asks[0].question).toBe(SHARED_QUESTION);
        expect(dialog.asks[0].rows.map(({ line }) => line)).toEqual([102, 902]);
      } finally {
        resultValue(await catalog.confirm(dialog.receipt,
          finish === 'cancel' ? { kind: 'cancel' } : { kind: 'placeKept', choices: [1] }));
      }
      const kind = finish === 'cancel' ? 'canceled' : 'updated';
      expect(resultValue(await update)).toMatchObject({ data: { kind } });
      expect((await catalog.confirm(dialog.receipt, { kind: 'placeKept', choices: [0] })).ok).toBe(false);
      if (finish === 'place') {
        const result = resultValue(await readImportFile(store, file, { sheet: SHEET, headerRow: 2 }));
        expect(result.rows[99].slice(1, 3)).toEqual([SHARED_QUESTION, '']);
        expect(result.rows[899].slice(1, 3)).toEqual([SHARED_QUESTION, 'Kept lender answer']);
        return;
      }
      expect(readFileSync(file)).toEqual(base);
      expect(readFileSync(aside)).toEqual(saved);
      expect(readdirSync(archive)).toEqual(archives);
      expect(await snapshot()).toEqual(before);
    } finally {
      vi.restoreAllMocks();
    }
  });
}, processTimeout);
