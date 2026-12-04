// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { SetResponse } from '../../src/app/commands/questions';
import { keepImportedLog, logOf } from '../../src/app/qaLog';
import { readImportFile } from '../../src/app/transfer';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../desktop/hostLifecycleHarness';
import { QUESTIONS, SHEET, workbookPortfolio, writeSource } from './fileWorkflowWorkbookFixture';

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
    const outcome = resultValue(await dispatch({ name: 'UpdateQaLog', input: { dealId } }));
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
