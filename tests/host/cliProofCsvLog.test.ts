// @vitest-environment node
// The proof (#1739), a CSV log: a log adopted from a .csv file is updated through the CLI by saving a workbook beside
// it. `log` and the update's result name the workbook, and the CSV is left as it was.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { resultValue } from '../../src/domain/result';
import { findSoffice } from '../../src/backend/soffice';
import { hasOffice } from '../backend/officePrerequisites';
import { approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-csv-log-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

test.skipIf(!hasOffice)('an update to a CSV log is saved as a workbook that `log` and the result name', async () => {
  const pc = profile(program.file, path.join(root, 'pc'));
  await startTeam(pc, root, writeDataRoom(root));
  const folder = path.join(root, 'questions');
  mkdirSync(folder);
  const log = path.join(folder, 'Q&A log.csv');
  const rows = Array.from({ length: 10 }, (_, k) => `${k + 1},Question ${k + 1}: confirm item ${k + 1},,`);
  const text = ['No.,Question,Response,Notes', ...rows].join('\r\n') + '\r\n';
  writeFileSync(log, text);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', log, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', log, '--preview-id', preview.previewId, '--deal', '1');
  done(await pc.json('log', '--adopt', '--path', log, '-f', log, '--deal', '1'));
  expect(done(await pc.json('log', '--deal', '1')).file).toBe('Q&A log.csv');

  const [first] = done(await pc.json('questions', '--deal', '1')).items;
  done(await pc.json('answer', 'questions', first.id, 'Done', '--deal', '1'));
  const updated = done(await pc.json('log', '--retry', '--deal', '1'));
  expect(updated).toMatchObject({ kind: 'updated' });
  expect(updated.path).toBe(path.join(folder, 'Q&A log.xlsx'));
  expect(done(await pc.json('log', '--deal', '1'))).toMatchObject({ file: 'Q&A log.xlsx', folder });
  expect(readFileSync(log, 'utf8')).toBe(text);
  const convert = libreOfficeConverter({ soffice: findSoffice()!, profile: path.join(root, 'office-profile') });
  const table = resultValue(await libreOfficeSheets(convert).read(
    readFileSync(path.join(folder, 'Q&A log.xlsx')), 'Q&A log.xlsx', { sheet: 'Sheet1' }));
  expect(table.rows[0][2]).toBe('Done');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
