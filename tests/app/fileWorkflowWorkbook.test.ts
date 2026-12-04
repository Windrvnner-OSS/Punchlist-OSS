// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { importKey, initializeKeptImports, keptImport, keptImportsReady, saveImport } from '../../src/app/keptImports';
import type { QaChoices } from '../../src/app/qaImport';
import { windowCatalog } from '../../src/app/windowCatalog';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { readImportFile, type ImportTable } from '../../src/app/transfer';
import { findingsSheet, prepareImport, questionsSheet, suggestMapping, type ImportRow }
  from '../../src/domain/importExport';
import { pickedImports } from '../../src/desktop/importSelection';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../desktop/hostLifecycleHarness';
import {
  QUESTIONS, SHEET, workbookPortfolio, writeSource, type WorkbookFixture,
} from './fileWorkflowWorkbookFixture';

it('exports a portfolio workbook with ordered questions through the final physical row', async () => {
  await workbookPortfolio(async ({ store, dealId, dispatch, questions, snapshot, before }) => {
    const outcome = resultValue(await dispatch({
      name: 'ExportQuestions', input: { dealId, status: 'all', workstream: '', askedBy: [''] },
    }));
    expect(outcome).toMatchObject({ kind: 'action', data: { status: 'saved', rows: QUESTIONS, cellsCut: 0 } });
    if (outcome.kind !== 'action') throw new Error('Expected the spreadsheet export');
    const { path: file } = outcome.data as { path: string };
    expect(path.extname(file)).toBe('.xlsx');
    const table = resultValue(await readImportFile(store, file));
    const [columns, ...rows] = questionsSheet(questions);
    expect(table.columns).toEqual(columns);
    expect(table.rows).toEqual(rows.map((row) => row.map(String)));
    expect(table.lastRow).toBe(QUESTIONS + 1);
    expect(table.lines?.at(-1)).toBe(QUESTIONS + 1);
    expect(await snapshot()).toEqual(before);
  });
}, processTimeout);

it('exports the selected findings in workbook order with their headings and sources', async () => {
  await workbookPortfolio(async ({ store, dealId, dispatch, snapshot, before }) => {
    const expected = dealFindings(store.get(), dealId).filter(({ workstream }) => workstream === 'Finance');
    expect(expected).toHaveLength(120);
    const outcome = resultValue(await dispatch({
      name: 'ExportFindings', input: { dealId, status: 'open', workstream: 'Finance', reviewedOnly: false },
    }));
    expect(outcome).toMatchObject({ kind: 'action', data: { status: 'saved', rows: expected.length, cellsCut: 0 } });
    if (outcome.kind !== 'action') throw new Error('Expected the findings export');
    const { path: file } = outcome.data as { path: string };
    expect(path.extname(file)).toBe('.xlsx');
    const table = resultValue(await readImportFile(store, file));
    const [columns, ...rows] = findingsSheet(expected);
    expect(table.columns).toEqual(columns);
    expect(table.rows).toEqual(rows.map((row) => row.map(String)));
    expect(table.lastRow).toBe(expected.length + 1);
    expect(await snapshot()).toEqual(before);
  });
}, processTimeout);

it('keeps exact workbook choices and refuses stale or repeated submission without writes', async () => {
  await workbookPortfolio(async (fixture) => {
    const { store, file, before, snapshot, questions } = fixture;
    const finalText = 'Does the final agreement need a new consent?';
    const source = await writeSource(fixture, (rows) => {
      rows[rows.length - 1][3] = 'Pending lender review';
      rows.push([QUESTIONS + 1, finalText, '', 'Open', 'Final line']);
    });
    const table = resultValue(await readImportFile(store, file, { sheet: SHEET, headerRow: 2 }));
    const { rows, unread } = prepareImport(table.rows, table.mapping, table.lines);
    expect(table.lastRow).toBe(QUESTIONS + 3);
    expect(rows.map(({ line, n, text }) => ({ line, n, text }))).toEqual([
      ...questions.map(({ n, text }, index) => ({ line: index + 3, n, text })),
      { line: QUESTIONS + 3, n: QUESTIONS + 1, text: finalText },
    ]);
    expect(rows.at(-1)).toMatchObject({ line: QUESTIONS + 3, text: finalText });
    expect(unread).toEqual([`Row ${QUESTIONS + 2} Status: Pending lender review`]);
    expect(readFileSync(file)).toEqual(source);
    expect(await snapshot()).toEqual(before);
    await checkRetainedImport(fixture, table, rows, finalText);
    expect(readFileSync(file)).toEqual(source);
  });
}, processTimeout);

it('submits the current workbook form once and refuses an older mapping', async () => {
  await workbookPortfolio(async (fixture) => {
    const { store, dealId, dispatch, snapshot, before } = fixture;
    const added = 'Does the final agreement need a new consent?';
    const bytes = await writeSource(fixture, (rows) => {
      rows[rows.length - 1][3] = 'Pending lender review';
      rows.push([QUESTIONS + 1, added, '']);
    });
    expect((await dispatch({ name: 'SelectQaImport', input: { dealId } })).ok).toBe(true);
    const opened = resultValue(await dispatch({ name: 'OpenQaImport', input: { dealId, fresh: true } }));
    if (opened.kind !== 'qaImportForm') throw new Error('Expected a Q&A import form');
    const { form } = opened;
    await checkOutsideRefusal(store, dealId, form.id);
    const send = (change: unknown) => dispatch({ name: 'QaImportForm', input: { id: form.id, change } });
    await loadPickedWorkbook(fixture, form, send);
    expect((await send({ kind: 'heading', text: '2', source: form.current.view.headingSource })).ok).toBe(true);
    expect(form.current.view.plan).toMatchObject({
      total: QUESTIONS + 1, unread: `Row ${QUESTIONS + 2} Status: Pending lender review`,
      // #1739: Every row whose question has two versions waits on its conflict and the rest is imported.
      preview: { created: 1, waiting: before.filter(({ conflict }) => conflict).length },
    });
    await checkHostedImportRoutes(fixture, added);
    const stale = { kind: 'submit', version: form.current.version };
    const pick = (field: string, value: number | null) =>
      send({ kind: 'column', field, value, version: form.current.version });
    expect((await pick('response', null)).ok).toBe(true);
    expect((await send(stale)).ok).toBe(false);
    expect(await snapshot()).toEqual(before);
    resultValue(await send({ kind: 'unmount' }));
    const reopened = resultValue(await dispatch({ name: 'OpenQaImport', input: { dealId, fresh: false } }));
    if (reopened.kind !== 'qaImportForm') throw new Error('Expected the retained Q&A import form');
    expect(reopened.form.current.view).toMatchObject({
      table: { sheet: SHEET }, heading: { text: '2' }, mapping: { response: null },
      plan: { unread: `Row ${QUESTIONS + 2} Status: Pending lender review` },
    });
    const submit = { name: 'QaImportForm', input: {
      id: reopened.form.id, change: { kind: 'submit', version: reopened.form.current.version },
    } };
    expect((await dispatch(submit)).ok).toBe(true);
    expect((await dispatch(submit)).ok).toBe(false);
    const after = await snapshot();
    expect(after).toHaveLength(QUESTIONS + 1);
    expect(dealQuestions(store.get(), dealId).map(({ n, text }) => ({ n, text }))).toEqual([
      ...fixture.questions.map(({ n, text }) => ({ n, text })),
      { n: QUESTIONS + 1, text: added },
    ]);
    expect(after.filter(({ conflict }) => conflict)).toEqual(before.filter(({ conflict }) => conflict));
    expect(readFileSync(fixture.file)).toEqual(bytes);
  });
}, processTimeout);

async function loadPickedWorkbook(
  { store, file: filePath }: WorkbookFixture, form: import('../../src/app/windowQaImport').QaImportFormOutcome['form'],
  send: (change: unknown) => ReturnType<WorkbookFixture['dispatch']>,
) {
  const selection = pickedImports();
  const file = new File([], 'Portfolio Q&A.xlsx');
  store.services.fs.pathFor = (picked) => picked === file ? filePath : '';
  store.services.fs.readPath = selection.read;
  const load = () => send({ kind: 'load', file, version: form.current.version });
  await load();
  expect(form.current.view.table).toBeNull();
  selection.add(filePath);
  expect((await load()).ok).toBe(true);
  expect((await selection.read(filePath)).ok).toBe(false);
  const coverVersion = form.current.version;
  expect((await send({ kind: 'sheet', sheet: SHEET, version: coverVersion })).ok).toBe(true);
  expect((await send({ kind: 'sheet', sheet: 'Cover', version: coverVersion })).ok).toBe(false);
  expect((await send({ kind: 'load', file, version: coverVersion })).ok).toBe(false);
  expect(form.current.view.table?.sheet).toBe(SHEET);
}

async function checkHostedImportRoutes({ store, dealId, snapshot, before }: WorkbookFixture, text: string) {
  const { rows } = prepareImport([[text]], suggestMapping(['Question']));
  const input = { dealId, rows };
  // #1739: The window session refuses the hosted import actions; a hosted session owns the preview and the receipt.
  const hosted = createCatalogSession(store, { kind: 'desktop' });
  try {
    await expect(hosted.dispatch({ name: 'PreviewQaImport', input }))
      .resolves.toMatchObject({ ok: true, value: { kind: 'action', data: { created: 1 } } });
    const pending = resultValue(await hosted.dispatch({ name: 'ApplyQaImport', input }));
    if (pending.kind !== 'confirmation') throw new Error('Expected import approval');
    await expect(hosted.confirm(pending.receipt, { kind: 'cancel' }))
      .resolves.toEqual({ ok: true, value: { kind: 'canceled' } });
    expect(await snapshot()).toEqual(before);
  } finally {
    hosted.dispose();
  }
}

async function checkOutsideRefusal(store: WorkbookFixture['store'], dealId: string, id: string) {
  const outside = createCatalogSession(store, { kind: 'outside' });
  const refused = (recordId: string) => ({
    ok: false, error: { kind: 'notFound', message: 'Catalog entry not found', recordId },
  });
  try {
    await expect(outside.dispatch({ name: 'SelectQaImport', input: { dealId } }))
      .resolves.toEqual(refused('SelectQaImport'));
    await expect(outside.dispatch({ name: 'OpenQaImport', input: { dealId, fresh: true } }))
      .resolves.toEqual(refused('OpenQaImport'));
    const change = { kind: 'submit', version: 0 };
    await expect(outside.dispatch({ name: 'QaImportForm', input: { id, change } }))
      .resolves.toEqual(refused('QaImportForm'));
  } finally {
    outside.dispose();
  }
}

async function checkRetainedImport(
  { store, dealId, file, dispatch, snapshot, before }: WorkbookFixture,
  table: ImportTable, rows: ImportRow[], finalText: string,
) {
  const choices: QaChoices = {
    path: file, mapping: table.mapping, answered: false, makeLog: false, touched: true,
  };
  const keeper = new MemoryKeptImports();
  initializeKeptImports(keeper);
  await keptImportsReady;
  const submission = 'qa-import:workbook';
  const { bytes: _bytes, ...metadata } = table;
  expect(await saveImport(importKey.qa(dealId), {
    table, choices, submission: { key: submission, table: metadata, choices, rows },
  })).toBe(true);
  initializeKeptImports(keeper);
  await keptImportsReady;
  expect(keptImport(importKey.qa(dealId))).toMatchObject({
    table: { sheet: SHEET, headerRow: 2, lastRow: QUESTIONS + 3 }, choices,
  });
  const journal = async () => resultValue(await store.services.repo.list('op'));
  const originalOps = await journal();
  const name = 'SubmitRetainedQaImport';
  const unavailable = { ok: false, error: { kind: 'notFound', message: 'The saved import is no longer available' } };
  const input = { dealId, submission, sheet: SHEET, headerRow: 2, choices };
  await expect(dispatch({ name, input: { ...input, sheet: 'Cover' } })).resolves.toEqual(unavailable);
  expect(await journal()).toEqual(originalOps);
  expect(await snapshot()).toEqual(before);
  await expect(dispatch({ name, input })).resolves.toMatchObject({ ok: true });
  const after = await snapshot();
  expect(after).toHaveLength(QUESTIONS + 1);
  expect(dealQuestions(store.get(), dealId).at(-1)?.text).toBe(finalText);
  expect(after.filter(({ conflict }) => conflict)).toEqual(before.filter(({ conflict }) => conflict));
  const writtenOps = await journal();
  await expect(dispatch({ name, input })).resolves.toEqual(unavailable);
  expect(await snapshot()).toEqual(after);
  expect(await journal()).toEqual(writtenOps);
}
