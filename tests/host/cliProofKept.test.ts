// @vitest-environment node
// The proof (#1739), an edit kept aside: a log adopted from a file, saved over while the app updated it, comes back at
// the next update; a row that reads like two others is placed by choice.
import { processDeadlines } from '../setup/processDeadlines';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { RETAINED_EDIT_AGE } from '../../src/backend/qaLogFolder';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { resultValue } from '../../src/domain/result';
import { windowsPath } from '../../src/domain/sheets';
import { findSoffice } from '../../src/backend/soffice';
import { hasOffice } from '../backend/officePrerequisites';
import { datedWorkbookNames } from '../backend/qaLogWorkingFiles';
import { approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-kept-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const TWICE = 'Is the lease assignable?';
const KEPT_ATTEMPT = 'abcdef01';
const SHEET = 'Q&A log';
const LOG = 'Q&A log.xlsx';

/** Advance the apparent age of the kept edit, without changing the log or the host's clock. */
function agedEditProfile(dir: string) {
  const ageFixture = path.join(dir, 'kept-clock.cjs');
  writeFileSync(ageFixture, `
    const fs = require('node:fs');
    const path = require('node:path');
    const stat = fs.statSync;
    fs.statSync = (file, ...options) => {
      const result = stat(file, ...options);
      if (result && typeof file === 'string' && path.dirname(file) === ${JSON.stringify(path.join(dir, 'questions'))}
        && path.basename(file).startsWith('~qa-log-') && file.endsWith('.old')
        && path.basename(file).includes('.${KEPT_ATTEMPT}.')) {
        result.ctimeMs -= ${RETAINED_EDIT_AGE};
      }
      return result;
    };
  `);
  return profile(program.file, path.join(dir, 'pc'), {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(ageFixture)}`].filter(Boolean).join(' '),
  });
}

/** The log's workbook, made once with real LibreOffice: two rows that read alike, after ten others. */
let logBytes: Uint8Array;
beforeAll(async () => {
  if (!hasOffice) return;
  const rows = Array.from({ length: 10 }, (_, k) => [`${k + 1}`, `Question ${k + 1}: confirm item ${k + 1}`, '', '']);
  const grid = [['No.', 'Question', 'Response', 'Notes'], ...rows, ['', TWICE, '', ''], ['', TWICE, '', '']];
  const convert = libreOfficeConverter({ soffice: findSoffice()!, profile: path.join(root, 'office-profile') });
  logBytes = resultValue(await libreOfficeSheets(convert).write(SHEET, grid)).bytes;
}, processTimeout);

/**
 * A team with the log adopted and one answer sent, then someone's save of the archived version set aside beside it by
 * an update that raced it. Each case has its own folder, so it has its own time for the real Office steps.
 */
async function prepareKeptEdit(name: string) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  const pc = agedEditProfile(dir);
  await startTeam(pc, dir, writeDataRoom(dir));
  const folder = path.join(dir, 'questions');
  mkdirSync(folder);
  const log = path.join(folder, LOG);
  writeFileSync(log, logBytes);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', log, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', log, '--preview-id', preview.previewId, '--deal', '1');
  done(await pc.json('log', '--adopt', '--path', log, '-f', log, '--deal', '1'));

  // the app answers a question, and its update files the log as it was in the archive
  const [first] = done(await pc.json('questions', '--deal', '1')).items;
  done(await pc.json('answer', 'questions', first.id, 'Done', '--deal', '1'));
  done(await pc.json('log', '--retry', '--deal', '1'));
  const archive = path.join(folder, '01. Archive');
  const snapshots = datedWorkbookNames(archive).filter((entry) => path.extname(entry) === '.xlsx');
  expect(snapshots).toHaveLength(1);
  const [entry] = snapshots;
  const base = readFileSync(path.join(archive, entry));
  const theirs = editXlsx(new Uint8Array(base), SHEET, [{ kind: 'cell', row: 11, col: 2, value: 'Yes' }]);
  const prefix = `~qa-log-${sha(Buffer.from(windowsPath(LOG)))}`;
  const aside = `${prefix}.${KEPT_ATTEMPT}.${sha(Buffer.from(entry))}.${sha(base)}.old`;
  writeFileSync(path.join(folder, aside), theirs);
  return { pc, log };
}

/** The fixture reports the set-aside edit as already old enough by the folder's clock. */
async function askedWhereItGoes(pc: ReturnType<typeof agedEditProfile>) {
  const asked = await until('the kept edit to ask where it goes', async () => {
    await pc.json('log', '--retry', '--deal', '1');
    return pc.json('log', '--deal', '1');
  }, (result) => result.body?.data?.needsPlacing?.length > 0);
  const [ask] = asked.body.data.needsPlacing;
  expect(ask).toMatchObject({ text: TWICE, rows: [{ row: 12 }, { row: 13 }] });
  return ask;
}

test.skipIf(!hasOffice)('a kept edit on a row that reads like two others asks where it goes', async () => {
  const { pc } = await prepareKeptEdit('asks');
  await askedWhereItGoes(pc);
}, processTimeout);

test.skipIf(!hasOffice)('a kept edit on a row that reads like two others is placed where the person says', async () => {
  const { pc, log } = await prepareKeptEdit('places');
  const ask = await askedWhereItGoes(pc);
  const choices = JSON.stringify([{ file: ask.file, hash: ask.hash, row: 12 }]);
  expect(done(await pc.json('place', 'edits', '--choices', choices, '--deal', '1'))).toMatchObject({ kind: 'updated' });
  const convert = libreOfficeConverter({ soffice: findSoffice()!, profile: path.join(root, 'places-office-profile') });
  const table = resultValue(await libreOfficeSheets(convert).read(readFileSync(log), LOG, { sheet: SHEET }));
  expect(table.rows[10][2]).toBe('Yes');
  expect(table.rows[11][2]).toBe('');
  expect(done(await pc.json('log', '--deal', '1')).needsPlacing).toEqual([]);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
