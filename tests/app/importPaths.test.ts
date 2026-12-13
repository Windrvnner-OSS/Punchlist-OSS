// @vitest-environment node
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PreviewQaImport, ApplyQaImport, HostedQaApplyInput } from '../../src/app/actions/qaImport';
import { PreviewIssuesList, ApplyIssuesList } from '../../src/app/actions/issuesList';
import { PreviewChecklistImport, ApplyChecklistImport } from '../../src/app/actions/checklistImport';
import { KeepImportedLog } from '../../src/app/actions/keepImportedLog';
import { openImportFile } from '../../src/app/importFile';
import { readFileAtPath } from '../adapters/readFileAtPath';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import type { FolderRuntime } from '../../src/host/runtime';
import { dealQuestions } from '../../src/app/state';
import { fail, failureText, ok, type Result } from '../../src/domain/result';
import { tableFrom } from '../../src/domain/sheets';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { emptyDeal, largeDeal, make } from './dealKit';
import { files } from './qaLogFixture';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-imports-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function value<T>(result: Result<T>): T {
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
}

function inputFile(name: string, text: string) {
  const file = path.join(root, name);
  fs.writeFileSync(file, text);
  return file;
}

const importApp = () => make({ fs: { readPath: readFileAtPath } });

it('previews and applies every question from a real CSV path without rereading it', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const questions = portfolioQuestions();
  const csv = questions.map((text, i) => `${i + 1},"${text.replaceAll('"', '""')}",Counsel`).join('\r\n');
  const file = inputFile('Counsel questions.csv', 'No.,Question,Submitted by\r\n' + csv);
  const reviewed = value(await PreviewQaImport.run(store, { dealId, path: file }));
  expect(reviewed.created).toBe(questions.length);
  if (!reviewed.preparedRows) throw new Error('No rows in the file preview');
  const { preparedRows: rows } = reviewed;
  fs.rmSync(file);
  const applied = await ApplyQaImport.run(store, { dealId, rows, path: file });
  expect(value(applied).created).toBe(questions.length);
  expect(dealQuestions(store.get(), dealId).map((question) => question.text)).toEqual(questions);
});

function hostedImports(store: ReturnType<typeof make>['store']) {
  const controller = new AbortController();
  const peer = createCatalogPeer(controller.signal);
  const runtime = { store, retired: controller.signal } as FolderRuntime;
  return {
    async preview(input: { dealId: string; path: string; page?: number; list?: string }) {
      const { path: file, ...selection } = input;
      const staged = await peer(runtime, {
        method: 'catalog.stageFile', payload: { name: path.basename(file) }, bytes: fs.readFileSync(file),
      }) as Result<{ fileGrant: string }>;
      return await peer(runtime, {
        method: 'catalog.dispatch', payload: { name: 'PreviewQaImport', input: selection, ...value(staged) },
      }) as Result<{ kind: 'action'; data: unknown }>;
    },
    dispose: () => controller.abort(),
  };
}

it('pages path outcomes and their prepared inputs without returning the entire file to a hosted caller', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map(({ n, text }) =>
    `${n},"${text}",Counsel,Delivered.`);
  const file = inputFile('Lender log.csv', 'No.,Question,Submitted by,Response\n' + rows.join('\n'));
  const peer = hostedImports(store);
  const result = value(await peer.preview({ dealId, path: file, page: 40 }));
  if (result.kind !== 'action') throw new Error('Expected a page of outcomes');
  expect(result.data).toMatchObject({
    page: 40, pages: 40, total: 1000, updated: 1000, items: expect.arrayContaining([
      expect.objectContaining({
        n: 1000, outcome: 'updated', input: expect.objectContaining({ n: 1000, response: 'Delivered.' }),
      }),
    ]),
  });
  expect(result.data).toHaveProperty('items.length', 25);
  expect(result.data).not.toHaveProperty('preparedRows');
  expect(result.data).not.toHaveProperty('source.rows');
  peer.dispose();
});

it('uses the requested worksheet and heading and keeps the reviewed log metadata', async () => {
  const made = importApp();
  const { store } = made;
  store.services.qaLogs = files().f;
  const dealId = await emptyDeal(made);
  const file = inputFile('Counterparty.xlsx', 'Workbook fixture');
  const sheets = [
    { name: 'Notes', grid: [['Question'], ['Do not import the cover note.']] },
    { name: 'Lenders', grid: [
      ['Lender Q&A'], [], ['No.', '', 'Request', 'Response'], ['1', '', 'Escrow balance?', '  CAD 42  '],
    ] },
  ];
  store.services.sheets.read = async (_bytes, _name, options) => {
    const table = tableFrom(sheets, options);
    return table ? ok(table) : fail({ kind: 'invalid', message: 'No table' });
  };
  const input = { dealId, path: file, sheet: 'Lenders', headerRow: 3, mapping: { text: 1 } };
  expect(await PreviewQaImport.run(store, { ...input, sheet: 'LENDERS' })).toMatchObject({
    ok: true, value: { source: { sheet: 'Lenders', headerRow: 3, cols: [0, 2, 3] } },
  });
  expect(await PreviewQaImport.run(store, { ...input, sheet: 'Missing' })).toMatchObject({ ok: false });
  expect(await PreviewQaImport.run(store, { ...input, headerRow: 99 })).toMatchObject({ ok: false });
  expect(await PreviewQaImport.run(store, { ...input, mapping: { text: 9 } })).toMatchObject({ ok: false });
  const preview = value(await PreviewQaImport.run(store, input));
  if (!preview.source || !preview.preparedRows) throw new Error('No source in the file preview');
  expect(preview.source).toMatchObject({ sheet: 'Lenders', headerRow: 3, cols: [0, 2, 3] });
  fs.rmSync(file);
  value(await ApplyQaImport.run(store, { dealId, rows: preview.preparedRows, path: file }));
  expect(dealQuestions(store.get(), dealId)[0].text).toBe('Escrow balance?');

});

it('does not let two deals claim the same log through different spellings of its path', async () => {
  const made = importApp();
  const { store } = made;
  store.services.qaLogs = files().f;
  const dealId = await emptyDeal(made);
  await emptyDeal(made, 'Second borrower');
  const another = Object.keys(store.get().deals).find((id) => id !== dealId)!;
  const file = inputFile('Syndicate.csv', 'Question\nIs consent outstanding?');
  const alias = `${path.dirname(file)}${path.sep}.${path.sep}${path.basename(file)}`;
  const review = value(await PreviewQaImport.run(store, { dealId, path: file }));
  if (!review.source || !review.preparedRows) throw new Error('No source in the file preview');
  value(await KeepImportedLog.run(store, { dealId, ...review.source }));

  const refused = { ok: false, error: { kind: 'rejected' } };
  expect(await PreviewQaImport.run(store, { dealId: another, path: alias })).toMatchObject(refused);
  const apply = { dealId: another, rows: review.preparedRows, path: alias };
  expect(await ApplyQaImport.run(store, apply)).toMatchObject(refused);
  const otherLog = { dealId: another };
  expect(await KeepImportedLog.run(store, { ...otherLog, path: alias })).toMatchObject(refused);
  const relative = 'unreviewed/Syndicate.csv';
  expect(await ApplyQaImport.run(store, { ...apply, path: relative })).toMatchObject(refused);
  expect(await KeepImportedLog.run(store, { ...otherLog, path: relative })).toMatchObject(refused);
});

it('previews and applies the issues and checklist files with the original file text', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const issue = 'The noteholders must consent before the transfer.';
  const issueFile = inputFile('Advisor issues.txt', issue);
  store.services.docs.attach = async (_id, file) => {
    expect(file.name).toBe('Advisor issues.txt');
    expect(new TextDecoder().decode(file.bytes)).toBe(issue);
    return ok({ doc: file.name, docId: 'doc_advisor' });
  };
  store.services.ai.issuesList = async () => ok({
    points: [{ n: '1', text: issue, title: 'Consent', workstream: 'Legal' }],
  });
  const listed = value(await PreviewIssuesList.run(store, { dealId, path: issueFile }));
  expect(listed.items).toHaveLength(1);
  expect(value(await ApplyIssuesList.run(store, { dealId, path: issueFile })).created).toBe(1);

  const item = 'Confirm the signed amended facility agreement.';
  const checklist = inputFile('Facility checklist.txt', item);
  store.services.ai.readList = async ({ lines }) => {
    expect(lines).toEqual([item]);
    return ok({ lines: [{ k: 'item', n: 1 }] });
  };
  const reviewed = value(await PreviewChecklistImport.run(store, { layer: 'broad', path: checklist }));
  expect(reviewed.file).toBe('Facility checklist.txt');
  expect(reviewed.items).toEqual([{ text: item, workstream: 'Other' }]);
  expectOk(await ApplyChecklistImport.run(store, reviewed));
});

it('reads and reviews the captured checklist through the public catalog after the file changes', async () => {
  const { store } = importApp();
  const text = 'Lease documents\r\n  1. Check the signed lease  \r\nExhibit\tRent roll';
  const file = inputFile('Leases.txt', `\uFEFF${text}`);
  store.services.ai.readList = async () => ok({ lines: [
    { n: 1, k: 'section' }, { n: 2, k: 'left' }, { n: 3, k: 'left' },
  ] });
  const controller = new AbortController();
  const peer = createCatalogPeer(controller.signal);
  const runtime = { store, retired: controller.signal } as FolderRuntime;
  const dispatch = async (name: string, input: unknown, grant?: object) => value(await peer(runtime, {
    method: 'catalog.dispatch', payload: { name, input, ...grant },
  }) as Result<{ kind: 'action'; data: unknown }>);
  try {
    const staged = await peer(runtime, {
      method: 'catalog.stageFile', payload: { name: 'Leases.txt' }, bytes: fs.readFileSync(file),
    }) as Result<{ fileGrant: string }>;
    const read = await dispatch('ReadChecklistImport', { path: file }, value(staged));
    if (read.kind !== 'action') throw new Error('Expected a checklist reading');
    const { reading, left } = read.data as { reading: unknown; left: unknown };
    expect(reading).toMatchObject({ source: { kind: 'file', file: 'Leases.txt', text } });
    expect(left).toEqual([{ line: 2, text: '  1. Check the signed lease  ' }, { line: 3, text: 'Exhibit\tRent roll' }]);
    fs.writeFileSync(file, 'Unrelated replacement text');
    const input = { layer: 'broad', reading, bringIn: [3, 2], askSame: false, askReword: false };
    const result = await dispatch('ReviewChecklistImport', input);
    expect(result).toMatchObject({ kind: 'action', data: { left: [], review: { items: [
      { text: '  1. Check the signed lease  ', section: 'Lease documents' },
      { text: 'Exhibit\tRent roll', section: 'Lease documents' },
    ] } } });
  } finally {
    controller.abort();
  }
}, processTimeout);

it('returns unread cells when a Q&A file contains only skipped rows', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const file = inputFile('Notes.csv', 'Number,Question,Note\n1,,Retention detail\n');
  const reviewed = value(await PreviewQaImport.run(store, { dealId, path: file, list: 'unread' }));
  expect(reviewed).toMatchObject({
    created: 0,
    updated: 0,
    items: ['Row 2 (no question) Number: 1; Note: Retention detail'],
  });
  expect(dealQuestions(store.get(), dealId)).toEqual([]);
});

it('carries skipped rows from a Q&A path through apply and omits an unchanged CLI operation', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const file = inputFile('Notes.csv', 'Number,Question,Note\n1,Confirm maturities,\n2,,Retention detail\n');
  const skippedRows = [{
    line: 3, reason: 'No question text',
    cells: [{ heading: 'Number', value: '2' }, { heading: 'Note', value: 'Retention detail' }],
  }];
  const input = ApplyQaImport.input.parse({ dealId, path: file });
  const first = value(await ApplyQaImport.run(store, input));
  expect(first.skippedRows).toEqual(skippedRows);
  expect(store.get().ops[first.opId!].input).toEqual({ dealId, skippedRows });
  expect(value(await ApplyQaImport.run(store, input)).opId).toBeUndefined();
});

it('shows the rows, dates and values the staged file could not give in its preview', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const file = inputFile('Counsel log.csv', [
    'No.,Question,Submitted by,Received,Priority',
    '1,Provide A.,Counsel,2026-11-01,High',
    '2,,Counsel,,',
    '3,Provide C.,Counsel,31/31/2026,',
    '4,Provide D.,Counsel,,Urgent',
  ].join('\n'));
  const peer = hostedImports(store);
  const preview = value(await peer.preview({ dealId, path: file }));
  if (preview.kind !== 'action') throw new Error('Expected a preview');
  const unread = { skipped: 1, badDates: 1, unknownValues: 1 };
  expect(preview.data).toMatchObject(unread);
  expect(preview.data).toHaveProperty('items.0.input.text', 'Provide A.');
  const named = value(await peer.preview({ dealId, path: file, list: 'unread' }));
  if (named.kind !== 'action') throw new Error('Expected the unread values');
  expect(named.data).toMatchObject({ list: 'unread', items: [
    'Row 3 (no question) No.: 2; Submitted by: Counsel', 'Row 4 Received: 31/31/2026', 'Row 5 Priority: Urgent',
  ] });
  peer.dispose();
});

it('refuses a path on the hosted apply input', () => {
  const rows: never[] = [];
  const input = { dealId: 'deal', rows };
  expect(HostedQaApplyInput.safeParse(input).success).toBe(true);
  expect(HostedQaApplyInput.safeParse({ ...input, path: '/etc/hostname' }).success).toBe(false);
});

it('returns a staged file\'s skipped-row cells so the apply can keep them', async () => {
  const made = importApp();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const file = inputFile('Lender log.csv', 'Number,Question,Note\n1,Confirm maturities,\n2,,Retention detail\n');
  const peer = hostedImports(store);
  const result = value(await peer.preview({ dealId, path: file }));
  if (result.kind !== 'action') throw new Error('Expected a preview');
  const data = result.data as { skippedRows?: { line: number; cells: unknown[] }[]; skipped: number };
  expect(data.skipped).toBe(1);
  expect(data.skippedRows).toHaveLength(1);
  const cells = data.skippedRows?.[0].cells;
  expect(cells).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'Retention detail' })]));
  const apply = { dealId, rows: [], skippedRows: data.skippedRows };
  expect(HostedQaApplyInput.safeParse(apply).success).toBe(true);
  peer.dispose();
});

it('keeps the original error when an already selected import cannot be read', async () => {
  const { store } = importApp();
  const driver = Object.assign(new Error('Read denied\nShare unavailable'), { provider: 'Stand-in', model: 'test' });
  const arrayBuffer = async () => {
    throw chained('Read selected bytes', driver);
  };
  const result = await openImportFile(store, { name: 'Questions.xlsx', arrayBuffer });
  expect(!result.ok && failureText(result.error)).toContain(
    'Stand-in (test): Read selected bytes: Read denied\nShare unavailable',
  );
});
