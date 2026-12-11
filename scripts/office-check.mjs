// Proves LibreOffice can do the spreadsheet work the tests need, before check:all runs them (#85).
//   node scripts/office-check.mjs        prints the converter's path and version, or why it cannot be used
// The converter is /usr/bin/soffice, the same one the tests use. It turns a two-sheet
// workbook into XLSX and back into one CSV per sheet, each on a fresh profile, as the app does. A missing converter,
// one that hangs, or one that writes the wrong result exits 1; `--version` alone would pass a build that hangs in Calc.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STEP_MS = 90_000;
const SHEETS = [['Questions', 'Question,Response', 'What is the cap?,1.25x'], ['Notes', 'Note', 'Second sheet']];

/** The converter the tests use (officePrerequisites.ts). */
export const SOFFICE = '/usr/bin/soffice';

/** A flat OpenDocument spreadsheet holding SHEETS, one cell per comma-separated value. */
function flatWorkbook() {
  const cell = (text) => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`;
  const row = (line) => `<table:table-row>${line.split(',').map(cell).join('')}</table:table-row>`;
  const table = ([name, ...lines]) => `<table:table table:name="${name}">${lines.map(row).join('')}</table:table>`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
    + ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
    + ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
    + ' office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">'
    + `<office:body><office:spreadsheet>${SHEETS.map(table).join('')}</office:spreadsheet></office:body>`
    + '</office:document>';
}

/**
 * The timeout stops only the launcher; `soffice.bin` keeps running with the profile. On Linux every process that has
 * the profile argument as a whole word of its command line is ended, and this waits until none is left (Windows ends
 * the whole tree with the launcher). A problem ending them is returned as text, for the caller to add to its error.
 */
export function endLeftovers(profile, sync = spawnSync) {
  if (process.platform !== 'linux') return '';
  const argument = `-env:UserInstallation=${pathToFileURL(profile).href}`;
  const pattern = `(^| )${argument.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`;
  const killed = sync('pkill', ['-KILL', '-f', '--', pattern], { encoding: 'utf8' });
  // pkill's status 1 means that nothing was left to end
  if (killed.error || (killed.status ?? 2) > 1) {
    return `; could not end LibreOffice: ${killed.error?.message ?? killed.stderr.trim()}`;
  }
  for (let look = 0; look < 100; look++) {
    const found = sync('pgrep', ['-f', '--', pattern], { encoding: 'utf8' });
    // pgrep's status 1 means that none is left; anything else that is not 0 is a failure to look
    if (found.error || (found.status ?? 2) > 1) {
      return `; could not look for LibreOffice: ${found.error?.message ?? found.stderr.trim()}`;
    }
    if (found.status === 1) return '';
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return '; LibreOffice was still running after 10 s';
}

/** Runs the converter on a fresh profile; throws with the reason when it fails or takes longer than STEP_MS. */
function run(soffice, dir, args, sync) {
  const profile = fs.mkdtempSync(path.join(dir, 'profile-'));
  const result = sync(soffice, [`-env:UserInstallation=${pathToFileURL(profile).href}`, ...args], {
    encoding: 'utf8', timeout: STEP_MS,
  });
  if (result.error?.code === 'ETIMEDOUT') {
    const leftovers = endLeftovers(profile, sync);
    throw new Error(`no result within ${STEP_MS / 1000} s: ${args.join(' ')}${leftovers}`);
  }
  if (result.error) throw new Error(`could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`exit ${result.status}: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

/** Converts the workbook to XLSX and back to one CSV per sheet, and checks every sheet's text came back. */
export function checkOffice(soffice, sync = spawnSync) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-check-'));
  try {
    const version = run(soffice, dir, ['--version'], sync);
    fs.writeFileSync(path.join(dir, 'in.fods'), flatWorkbook());
    const xlsx = 'xlsx:Calc MS Excel 2007 XML';
    run(soffice, dir, ['--headless', '--convert-to', xlsx, '--outdir', dir, path.join(dir, 'in.fods')], sync);
    const out = path.join(dir, 'out');
    const csv = 'csv:Text - txt - csv (StarCalc):44,34,76,1,,1033,true,true,false,false,false,-1';
    run(soffice, dir, ['--headless', '--convert-to', csv, '--outdir', out, path.join(dir, 'in.xlsx')], sync);
    for (const [name, ...lines] of SHEETS) {
      const file = path.join(out, `in-${name}.csv`);
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim() : '(no file)';
      const expected = lines.map((line) => line.split(',').map((value) => `"${value}"`).join(',')).join('\n');
      const same = text.replace(/\r\n/g, '\n') === expected;
      if (!same) throw new Error(`sheet ${name} came back as ${JSON.stringify(text)}`);
    }
    return version;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The converter and its version once it has converted the workbook; throws with the reason it cannot be used. */
export function usableOffice(soffice = SOFFICE, sync = spawnSync) {
  if (!fs.existsSync(soffice)) throw new Error(`LibreOffice was not found: install it at ${soffice}`);
  try {
    return { soffice, version: checkOffice(soffice, sync) };
  } catch (error) {
    throw new Error(`LibreOffice ${soffice} cannot convert spreadsheets: ${error.message}`, { cause: error });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { soffice, version } = usableOffice();
    console.log(`LibreOffice ${soffice}: ${version}; spreadsheets convert`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
