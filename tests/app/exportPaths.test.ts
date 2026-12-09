// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExportFindings } from '../../src/app/actions/exportFindings';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { startLog, updateQaLog } from '../../src/app/qaLog';
import { checkExportPath, writeFileAtPath } from '../../src/backend/exportFile';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { fail, ok } from '../../src/domain/result';
import { readCsv } from '../../src/domain/sheets';
import { failDealLoads, FINDINGS, freshStore, largeDeal, make, QUESTIONS } from './dealKit';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-exports-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function savedRows(file: string) {
  const result = readCsv(fs.readFileSync(file));
  if (!result.ok) throw new Error(result.error.message);
  return result.value.rows;
}

it('loads both exports from a cold client and never replaces a file', async () => {
  const to = path.join(root, 'questions.csv');
  const findingsPath = path.join(root, 'findings.csv');
  const made = make({ fs: { writePath: writeFileAtPath } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fs.writeFileSync(to, 'Existing file');
  expect(await ExportQuestions.run(fresh, { dealId, to })).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(fs.readFileSync(to, 'utf8')).toBe('Existing file');
  const free = path.join(root, 'questions-new.csv');
  expect(await ExportQuestions.run(fresh, { dealId, to: free }))
    .toMatchObject({ ok: true, value: { path: free, rows: QUESTIONS } });
  expect(savedRows(free)).toHaveLength(QUESTIONS);
  const other = await freshStore(made.store, dealId);
  expect(await ExportFindings.run(other, { dealId, to: findingsPath }))
    .toMatchObject({ ok: true, value: { path: findingsPath } });
  expect(savedRows(findingsPath).length).toBeGreaterThanOrEqual(FINDINGS);
  expect(await ExportFindings.run(other, { dealId, to: path.join(root, 'missing', 'findings.csv') }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(fs.readdirSync(root).sort()).toEqual(['findings.csv', 'questions-new.csv', 'questions.csv']);
});

const memoStore = () => make({
  fs: { checkPath: checkExportPath, writePath: writeFileAtPath },
  document: async (content) => ok({
    docx: new TextEncoder().encode(content), pdf: new TextEncoder().encode(content),
  }),
});

it('loads the memo on a cold client and writes the requested destination', async () => {
  const to = path.join(root, 'memo.docx');
  const made = memoStore();
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  const pdf = path.join(root, 'memo.pdf');
  expect(await MakeDealMemo.run(fresh, { dealId, to })).toEqual(ok({
    files: [{ path: to, format: 'docx' }, { path: pdf, format: 'pdf' }],
  }));
  expect(fs.readFileSync(to, 'utf8')).toContain('Project Proseware');
  expect(fs.existsSync(pdf)).toBe(true);
});

it.each(['load', 'checklist'])('does not write the memo when the cold %s read fails', async (stage) => {
  const to = path.join(root, 'incomplete.docx');
  const made = memoStore();
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  if (stage === 'load') failDealLoads(made);
  else fresh.services.ai.checklist = async () => fail({ kind: 'failed', message: 'Checklist could not be read' });
  expect(await MakeDealMemo.run(fresh, { dealId, to }))
    .toMatchObject({ ok: false, error: { kind: stage === 'load' ? 'unreachable' : 'failed' } });
  expect(fs.existsSync(to)).toBe(false);
  expect(fs.existsSync(to.replace('.docx', '.pdf'))).toBe(false);
});

it('creates a complete new Q&A log at the first free destination from a cold client', async () => {
  const occupied = path.join(root, 'Project Proseware Q&A log.csv');
  fs.writeFileSync(occupied, 'Existing file');
  const made = make();
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fresh.services.qaLogs = nodeQaLogs({});
  const file = path.join(root, 'Project Proseware Q&A log (2).csv');
  expect((await startLog(fresh, dealId, root)).ok).toBe(true);
  expect(savedRows(file)).toHaveLength(QUESTIONS);
  expect(fs.readFileSync(occupied, 'utf8')).toBe('Existing file');
  expect(await updateQaLog(fresh, dealId)).toMatchObject({ kind: 'updated' });
});

it('creates no output when the cold client cannot read the deal', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fresh.services.qaLogs = nodeQaLogs({});
  failDealLoads(made);
  expect((await startLog(fresh, dealId, root)).ok).toBe(false);
  expect(fs.readdirSync(root)).toEqual([]);
});
