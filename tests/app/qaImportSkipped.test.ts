// @vitest-environment node
import { expect, it } from 'vitest';
import { importKey, keptImport } from '../../src/app/keptImports';
import { keptQaImport, prepareQaImport, submitQaImport, type QaChoices } from '../../src/app/qaImport';
import { readImportBytes } from '../../src/app/transfer';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { ok } from '../../src/domain/result';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { choicesFor, csvFile, useKeptPort } from './qaImportKit';
import { failRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

it('keeps 50 skipped rows on the import operation and on a resumed unchanged receipt', async () => {
  const port = await useKeptPort();
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const key = importKey.qa(dealId);
  const questions = portfolioQuestions().slice(0, 2000);
  const seedTable = await readSkippedFixture(app, questions.map((text, index) => [String(index + 1), text]));
  const seed = {
    dealId, mode: 'merge' as const,
    rows: prepareQaImport(seedTable, seedTable.mapping).prepared.rows,
  };
  try {
    expect((await app.store.dispatch(ImportQuestions, seed)).ok).toBe(true);
    expect(dealQuestions(app.store.get(), dealId)).toHaveLength(2000);
    const grid = questions.slice(0, 1000).map((text, index) => index % 20 === 0
      ? [String(index + 1), '', ' missing question ', 'unheaded']
      : [String(index + 1), text, 'new note']);
    const table = await readSkippedFixture(app, grid);
    const choices: QaChoices = { ...choicesFor(table, null), mode: 'merge', answered: false };
    const { prepared } = prepareQaImport(table, choices.mapping);
    const skippedRows = Array.from({ length: 50 }, (_, index) => ({
      line: index * 20 + 2,
      cells: [
        { heading: 'Number', value: String(index * 20 + 1) },
        { heading: 'Note', value: ' missing question ' },
        { heading: '', value: 'unheaded' },
      ],
    }));
    const submit = () => submitQaImport(app.store, dealId, { table, choices }, prepared.rows);
    expect(await submit()).toEqual(ok(undefined));
    const changed = Object.values(app.store.get().ops).find((op) => op.command === 'ImportQuestions'
      && (op.input as { skippedRows?: unknown }).skippedRows);
    expect(changed?.input).toEqual({ dealId, mode: 'merge', skippedRows });

    const allow = failRecoveryWrite(app, (tx) => operationWrite(tx, 'ImportQuestions', 'succeeded'), 'Write refused');
    try {
      expect(await submit()).toMatchObject({ ok: false });
      expect(keptImport(key)?.submission).toMatchObject({ skippedRows });
    } finally {
      allow();
    }
    await useKeptPort(port);
    const saved = keptQaImport(key);
    if (!saved) throw new Error('The import was not retained');
    expect(await submitQaImport(app.store, dealId, saved, prepared.rows)).toEqual(ok(undefined));
    const receipt = Object.values(app.store.get().ops).find((op) => op.command === 'ImportQuestions'
      && op.id !== changed?.id && (op.input as { skippedRows?: unknown }).skippedRows);
    expect(receipt?.input).toMatchObject({ dealId, mode: 'merge', rows: prepared.rows, skippedRows });
  } finally {
    app.store.closing();
    await app.repo.close();
  }
}, 120_000);

async function readSkippedFixture(app: ReturnType<typeof recoveryApp>, rows: string[][]) {
  const file = await csvFile([['Number', 'Question', 'Note', ''], ...rows]);
  const read = await readImportBytes(app.store, file.name, new Uint8Array(await file.arrayBuffer()));
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}
