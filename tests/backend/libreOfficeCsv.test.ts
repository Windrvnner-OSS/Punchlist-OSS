// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { libreOfficeConverter } from '../../src/backend/libreOfficeConverter';
import * as officeProcess from '../../src/backend/officeProcess';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { observeImmediateTurns } from './immediateTurns';

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('reports a failed LibreOffice initialization that still leaves a usable profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-init-'));
  const input = path.join(dir, 'notes.rtf');
  const notes: ErrorNote[] = [];
  fs.writeFileSync(input, '{\\rtf1 notes}');
  installErrorNotes((note) => notes.push(note));
  const run = vi.spyOn(officeProcess, 'run').mockImplementation(async (_command, args) => {
    const profile = new URL(args[0].slice('-env:UserInstallation='.length));
    const user = path.join(fileURLToPath(profile), 'user');
    if (args.includes('--terminate_after_init')) {
      const library = path.join(user, 'basic', 'Standard');
      fs.mkdirSync(library, { recursive: true });
      fs.writeFileSync(path.join(library, 'script.xlb'), '</library:library>');
      throw new Error('initialization exited after writing the profile');
    }
    fs.writeFileSync(path.join(user, 'punchlist-done.txt'), 'ok 0 0');
  });
  try {
    const converter = libreOfficeConverter({ soffice: 'stand-in', profile: path.join(dir, 'lo') });
    expect(await converter.changes!(input)).toMatchObject({ tracked: 0 });
    expect(notes.map(({ text }) => text)).toEqual(['initialization exited after writing the profile']);
  } finally {
    run.mockRestore();
    installErrorNotes(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);

it('paces LibreOffice CSV output while preserving dates and line breaks (#444)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-csv-'));
  const input = path.join(dir, 'ledger.xlsx');
  const output = 'in-Ledger.csv';
  const row = [
    '11/02/2026', '"11/02/2026"', '"Senior term loan\r\nDrawdown"', '00125000', '"USD"', '"Facility A"',
    '"Treasury"', '"Approved"', '"Accrued interest"', '"Fixed"', '4.25', '"New York"', '"Quarterly"',
    '"Current"', '"Secured"', '03/14/2028', '"Principal"', '"Reconciled"', '"Complete"', '"North America"',
  ].join(',');
  const csv = '\uFEFF' + (row + '\r\n').repeat(85_000);
  fs.writeFileSync(input, '');
  const callTurns = observeImmediateTurns(10);
  // Stand in only for the external process, leaving staging, reading and parsing in the converter.
  const run = vi.spyOn(officeProcess, 'run').mockImplementation(async (_command, args) => {
    const outDir = args[args.indexOf('--outdir') + 1];
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(outDir, output), csv);
  });
  // Also isolate parsing from async file I/O. Older sync readers still use the call's observer.
  let parseTurns: ReturnType<typeof observeImmediateTurns> | undefined;
  const readFile = fs.promises.readFile;
  const reading = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
    const content = await readFile(file, options);
    if (typeof file === 'string' && path.basename(file) === output) parseTurns = observeImmediateTurns(10);
    return content;
  });
  try {
    const converter = libreOfficeConverter({ soffice: 'stand-in', profile: path.join(dir, 'lo') });
    const sheets = await converter.sheets!(input, false, false, true);
    expect((parseTurns ?? callTurns).count()).toBeGreaterThanOrEqual(10);
    expect(sheets.map(({ name }) => name)).toEqual(['Ledger']);
    const grid = sheets[0].grid;
    expect(grid).toHaveLength(85_000);
    expect(grid.at(-1)).toHaveLength(20);
    expect(grid.at(-1)?.slice(0, 4)).toEqual(['2026-11-02', '11/02/2026', 'Senior term loan\r\nDrawdown', '00125000']);
  } finally {
    reading.mockRestore();
    run.mockRestore();
    await Promise.all([callTurns.done, parseTurns?.done]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);
