// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ExportFindings } from '../../src/app/actions/exportFindings';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { UpdateQaLog } from '../../src/app/actions/updateQaLog';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { fail, ok } from '../../src/domain/result';
import { readCsv } from '../../src/domain/sheets';
import { failDealLoads, FINDINGS, freshStore, largeDeal, make, QUESTIONS } from './dealKit';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-exports-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const saveHere = (file: string) => async (_name: string, bytes: Uint8Array) => {
  fs.writeFileSync(file, bytes);
  return ok({ path: file });
};
const counsel = ['Counsel'];
const qa = { status: 'all', workstream: '', askedBy: counsel } as const;
const findings = { status: 'all', workstream: '', reviewedOnly: false } as const;

function savedRows(file: string) {
  const result = readCsv(fs.readFileSync(file));
  if (!result.ok) throw new Error(result.error.message);
  return result.value.rows;
}

it('loads the deal on a cold client and returns the destinations of both sheet exports', async () => {
  const questionsPath = path.join(root, 'reviewed questions.csv');
  const findingsPath = path.join(root, 'reviewed findings.csv');
  const made = make({ fs: { save: saveHere(questionsPath) } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  const questions = await ExportQuestions.run(fresh, { dealId, ...qa });
  expect(questions).toMatchObject({ ok: true, value: { path: questionsPath, status: 'saved', rows: QUESTIONS } });
  expect(savedRows(questionsPath)).toHaveLength(QUESTIONS);

  const other = await freshStore(made.store, dealId);
  other.services.fs = { ...other.services.fs, save: saveHere(findingsPath) };
  const exported = await ExportFindings.run(other, { dealId, ...findings });
  expect(exported).toMatchObject({ ok: true, value: { path: findingsPath, status: 'saved' } });
  expect(savedRows(findingsPath).length).toBeGreaterThanOrEqual(FINDINGS);
});

it('returns the chosen memo path after writing its file', async () => {
  const file = path.join(root, 'signed off memo.fodt');
  const made = make({ fs: { save: saveHere(file) } });
  const dealId = await largeDeal(made);
  expect(await MakeDealMemo.run(await freshStore(made.store, dealId), { dealId })).toEqual(ok({ path: file }));
  expect(fs.readFileSync(file, 'utf8')).toContain('Project Proseware');
});

it('keeps the memo destination untouched if the cold client cannot load the deal', async () => {
  const file = path.join(root, 'incomplete memo.fodt');
  const made = make({ fs: { save: saveHere(file) } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  failDealLoads(made);
  expect(await MakeDealMemo.run(fresh, { dealId })).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  expect(fs.existsSync(file)).toBe(false);
});

it('keeps the memo destination untouched when its checklist read fails', async () => {
  const file = path.join(root, 'incomplete checklist memo.fodt');
  const made = make({ fs: { save: saveHere(file) } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fresh.services.ai.checklist = async () => fail({ kind: 'failed', message: 'Checklist could not be read' });
  const result = await MakeDealMemo.run(fresh, { dealId });
  expect(result).toMatchObject({ ok: false, error: { message: 'Checklist could not be read' } });
  expect(fs.existsSync(file)).toBe(false);
});

it('creates a complete new Q&A log at the first free destination from a cold client', async () => {
  const occupied = path.join(root, 'Project Proseware Q&A log.csv');
  fs.writeFileSync(occupied, 'Existing file');
  const made = make({ fs: { pickFolders: async () => ok([root]) } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fresh.services.qaLogs = nodeQaLogs({});
  const file = path.join(root, 'Project Proseware Q&A log (2).csv');
  expect(await UpdateQaLog.run(fresh, { dealId })).toEqual(ok({ kind: 'created', unmerged: 0, path: file }));
  expect(savedRows(file)).toHaveLength(QUESTIONS);
  expect(fs.readFileSync(occupied, 'utf8')).toBe('Existing file');
  expect(await UpdateQaLog.run(fresh, { dealId })).toMatchObject({ ok: true, value: { kind: 'updated', path: file } });
});

it('creates no output when the cold client cannot read the deal or when the picker is canceled', async () => {
  const made = make({ fs: { pickFolders: async () => ok([root]) } });
  const dealId = await largeDeal(made);
  const fresh = await freshStore(made.store, dealId);
  fresh.services.qaLogs = nodeQaLogs({});
  failDealLoads(made);
  expect(await UpdateQaLog.run(fresh, { dealId })).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  expect(fs.readdirSync(root)).toEqual([]);

  made.store.services.qaLogs = fresh.services.qaLogs;
  made.store.services.fs.pickFolders = async () => ok([]);
  expect(await UpdateQaLog.run(made.store, { dealId })).toEqual(ok({ kind: 'canceled' }));
  expect(fs.readdirSync(root)).toEqual([]);
});
