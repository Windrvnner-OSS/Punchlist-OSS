/**
 * LibreOffice as the converter (docs/decisions.md): run without a window and with settings of its own, so it is apart
 * from any Office or LibreOffice the person has open. One conversion at a time, and no two runs at once share a
 * settings folder (see `holdFolder`).
 *
 * Tracked changes: LibreOffice prints them into the PDF as markup, deleted words included, and the converter leaves
 * them so. A document with no tracked changes converts as it is, so only a document that has some is marked up.
 * Comments are not printed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { control } from '../control';
import { parseCsv, type Sheet, type SheetEdit } from '../domain/sheets';
import type { ChangeList, Converter, ConvertInfo } from './convert';
import { editJob, MACRO, readChangeList } from './officeMacro';
import { refusal } from './refusal';
import { publishStagedPdf } from './stagedPdf';
import { noted } from '../ports/errorNotes';
import { whenSettled } from '../domain/errors';

/** stops a program and everything it started */
function killTree(pid: number | undefined): void {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-(pid as number), 'SIGKILL');
    }
  } catch (error) { noted(error, 'stopping LibreOffice'); /* already gone */ }
}

/** run a program and wait; when it overruns, it and everything it started are stopped */
function run(cmd: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((done, failed) => {
    // what the program says on its error stream goes to a file, so a child it leaves running cannot hold this open,
    // and is shown if it fails (Decision: No error is thrown away)
    const errors = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-office-')), 'stderr.txt');
    const errorFd = fs.openSync(errors, 'w');
    const said = () => {
      try { return fs.readFileSync(errors, 'utf8').trim(); }
      catch (error) { noted(error, 'reading the LibreOffice error file'); return ''; } finally {
        fs.rmSync(path.dirname(errors), { recursive: true, force: true });   // `force` ignores a folder already gone
      }
    };
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'ignore', errorFd], windowsHide: true, detached: process.platform !== 'win32',
    });
    fs.closeSync(errorFd);
    const stop = setTimeout(() => {
      killTree(child.pid);
      const text = said();
      failed(new Error(text ? `it took too long: ${text}` : 'it took too long'));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(stop);
      said();
      failed(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(stop);
      const text = said();
      if (code === 0) return done();
      const how = signal ? `stopped by ${signal}` : `exit ${code}`;
      failed(new Error(text ? `${how}: ${text}` : how));
    });
  });
}

/**
 * a file's extension in lower case, for a copy made under a short name; '' when it has none a file could have
 * (".v12 final", ".verylongext")
 */
export function shortExt(file: string): string {
  // "x": a name that is only an extension (".csv") keeps it
  const ext = path.extname(`x${path.basename(file.trim())}`).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '';
}

/**
 * A file whose name says Word or PowerPoint but whose first bytes say otherwise is not handed to a converter, which
 * might print it as text.
 */
function looksRight(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  const head = Buffer.alloc(8);
  let n = 0;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      n = fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    noted(error, 'reading the file head');
    return false;
  }
  const starts = (...bytes: number[]) => n >= bytes.length && bytes.every((b, i) => head[i] === b);
  if (['.docx', '.docm', '.dotx', '.pptx', '.ppsx', '.ppsm', '.pptm', '.odt', '.odp'].includes(ext)) {
    return starts(0x50, 0x4b, 0x03, 0x04);
  }
  if (['.doc', '.dot', '.ppt', '.pps'].includes(ext)) return starts(0xd0, 0xcf, 0x11, 0xe0);
  if (ext === '.rtf') return starts(0x7b, 0x5c, 0x72, 0x74, 0x66);
  return true;
}

/** takes the lock file for a settings folder, naming this process; false when another run holds it */
function takeLock(lock: string): boolean {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** true when a lock names a process that is gone (the app was stopped mid-run) */
function lockIsStale(lock: string): boolean {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(lock, 'utf8'));
  } catch (error) { noted(error, 'reading the lock file'); /* freed meanwhile, or not yet written */ }
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'EPERM';
  }
}

/**
 * A settings folder for one run of LibreOffice that no other run is using, so two runs at once (another converter, or
 * another copy of the app on the same folder) never read each other's job or overwrite each other's settings. It is the
 * first free one of `profile`, `profile-2`, `profile-3` and so on, held by a lock file beside it that names this
 * process until `free`. A lock whose process is gone (the app was stopped mid-run) is taken over. Folders are kept for
 * next time, since LibreOffice takes a few seconds to set one up.
 */
export function holdFolder(profile: string): { folder: string; free: () => void } {
  fs.mkdirSync(path.dirname(profile), { recursive: true });
  for (let n = 1; ; n++) {
    const folder = n === 1 ? profile : `${profile}-${n}`;
    const lock = `${folder}.lock`;
    let got = takeLock(lock);
    if (!got && lockIsStale(lock)) {
      fs.rmSync(lock, { force: true });
      got = takeLock(lock);
    }
    if (got) return { folder, free: () => fs.rmSync(lock, { force: true }) };
  }
}

/** removes the copies of documents left in a settings folder's `user`; one that cannot be removed stays */
function sweepCopies(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) { noted(error, 'listing the temporary folders'); /* not made yet */ }
  for (const name of names.filter((entry) => entry.startsWith('punchlist-in'))) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch (error) { noted(error, 'removing a temporary folder'); /* still held */ }
  }
}

/** the settings folders beside `profile`: `profile`, `profile-2`, … */
function siblingFolders(profile: string): string[] {
  const parent = path.dirname(profile);
  const base = path.basename(profile);
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch (error) { noted(error, 'listing the temporary folders'); return []; }
  const isOurs = (name: string) =>
    name === base || (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)));
  return names.filter(isOurs).map((name) => path.join(parent, name));
}

/** One way to run LibreOffice in a settings folder of its own, one piece of work at a time. */
interface Session {
  /** one run of LibreOffice with these arguments, in the settings folder the current work holds */
  start(...args: string[]): Promise<void>;
  /** runs one piece of work after the last, in a settings folder no other run is using */
  one<T>(work: () => Promise<T>): Promise<T>;
  /** the `user` folder of the settings folder the current work holds */
  user(): string;
  /** the macro is in place, in the settings folder LibreOffice made for itself */
  ready(): Promise<void>;
}

/** writes the macro library's file and lists it, when either is missing or out of date */
function installMacro(lib: string, list: string): void {
  const macroFile = path.join(lib, 'Punchlist.xba');
  if (!fs.existsSync(macroFile) || fs.readFileSync(macroFile, 'utf8') !== MACRO) fs.writeFileSync(macroFile, MACRO);
  const xlb = fs.readFileSync(list, 'utf8');
  if (xlb.includes('library:name="Punchlist"')) return;
  const entry = ' <library:element library:name="Punchlist"/>\n</library:library>';
  fs.writeFileSync(list, xlb.replace('</library:library>', entry));
}

function openSession(soffice: string, timeoutMs: number, profile: string): Session {
  let folder = profile; // the settings folder this work holds, set by `one`
  let swept = false;
  let queue: Promise<unknown> = Promise.resolve();
  const user = () => path.join(folder, 'user');
  const start = (...args: string[]) => run(
    soffice,
    [`-env:UserInstallation=${pathToFileURL(folder).href}`, '--headless', '--norestore', '--nologo', ...args],
    timeoutMs,
  );
  // once per session the settings folders with no lock beside them are cleared of copies too; one whose lock a
  // stopped app left is cleared when a run next takes it
  const sweepAll = () => {
    if (swept) return;
    swept = true;
    for (const dir of siblingFolders(profile)) {
      // checked just before each sweep, so a run that takes the folder meanwhile keeps its copy
      if (!fs.existsSync(`${dir}.lock`)) sweepCopies(path.join(dir, 'user'));
    }
  };
  const one = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      sweepAll();
      const held = holdFolder(profile);
      folder = held.folder;
      try {
        return await work();
      } finally {
        held.free();
      }
    });
    queue = whenSettled(next);
    return next;
  };
  async function ready() {
    const lib = path.join(user(), 'basic', 'Standard');
    const list = path.join(lib, 'script.xlb');
    // first use: LibreOffice makes its settings folder
    let startError: unknown;
    if (!fs.existsSync(list)) await start('--terminate_after_init').catch((error: unknown) => { startError = error; });
    if (!fs.existsSync(list)) {
      // why it did not start is kept (Decision: No error is thrown away)
      throw new Error('LibreOffice did not start', startError === undefined ? undefined : { cause: startError });
    }
    installMacro(lib, list);
  }
  return { start, one, user, ready };
}

/** the first free name for the copy of a file LibreOffice opens: a leftover still held does not stop this run */
function freeCopyName(user: string, file: string): string {
  let copy = '';
  for (let n = 1; !copy || fs.existsSync(copy); n++) {
    copy = path.join(user, `punchlist-in${n > 1 ? `-${n}` : ''}${shortExt(file)}`);
  }
  return copy;
}

interface MacroResult { had?: number; comments?: number; commentText?: string }

/** what the macro reported: its note says "ok", the tracked change and comment counts, then comment text */
function readNote(note: string): MacroResult {
  if (!note.startsWith('ok')) throw new Error(note.replace(/^failed: /, '') || 'it did not finish');
  const header = note.split('\n', 1)[0];
  const [, had, count] = header.split(' ');
  const comments = Number(count);
  const commentText = note.slice(header.length + 1).replace(/\r\n?/g, '\n');
  return {
    ...(had === undefined ? {} : { had: Number(had) }),
    ...(comments ? { comments, ...(commentText ? { commentText } : {}) } : {}),
  };
}

/** the macro's job file: the copy to open, where the PDF and the list of changes go ('-' for none), the shown name */
function jobFile(copy: string, out: string | null, list: string | null, shownAs: string): string {
  const url = (file: string | null) => (file ? pathToFileURL(file).href : '-');
  const name = shownAs.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return [url(copy), url(out), url(list), name, 'end', ''].join('\n');
}

/**
 * one run of the macro; returns how many tracked changes there were (undefined for a file that is not text)
 * LibreOffice is never given the file where it is: names from comparison tools can run past what Windows lets older
 * programs open (260 characters for the whole path), so it opens a copy under a short name in its own settings folder
 */
async function runMacroJob(
  session: Session, file: string, out: string | null, list: string | null, shownAs = path.basename(file),
): Promise<MacroResult> {
  if (!looksRight(file)) throw new Error('the file is not what its name says');
  await session.ready();
  const user = session.user();
  const done = path.join(user, 'punchlist-done.txt');
  fs.rmSync(done, { force: true });
  sweepCopies(user); // a copy that a run that was stopped left behind
  const copy = freeCopyName(user, file);
  let note: string;
  try {
    fs.copyFileSync(file, copy);
    fs.writeFileSync(path.join(user, 'punchlist-job.txt'), jobFile(copy, out, list, shownAs));
    await session.start('macro:///Standard.Punchlist.Run');
    note = fs.existsSync(done) ? fs.readFileSync(done, 'utf8').trim() : 'failed: nothing was reported';
  } finally {
    fs.rmSync(done, { force: true });
    try {
      fs.rmSync(copy, { force: true });
    } catch (error) {
      noted(error, 'removing a copied file');
      // a stopping LibreOffice can still hold the copy; the next run removes it
    }
  }
  return readNote(note);
}

function convertToPdf(session: Session) {
  return (file: string, outDir: string, outName: string, info?: ConvertInfo, shownAs?: string) =>
    session.one(() => {
      fs.mkdirSync(outDir, { recursive: true });
      const stage = (part: string) => runMacroJob(session, file, part, null, shownAs);
      return publishStagedPdf(path.join(outDir, outName), stage, info);
    });
}

function listChanges(session: Session) {
  return (file: string) => session.one(async (): Promise<ChangeList> => {
    const list = path.join(session.user(), 'punchlist-changes.txt');
    fs.rmSync(list, { force: true });
    try {
      const result = await runMacroJob(session, file, null, list);
      if (result.had === undefined || !fs.existsSync(list)) return { passages: [], tracked: 0, complete: true };
      return readChangeList(fs.readFileSync(list, 'utf8'));
    } finally {
      fs.rmSync(list, { force: true });
    }
  });
}

// A real date cell comes out unquoted and month first (11/02/2026, with its time if it has one); a text cell is always
// quoted. The date cell is written YYYY-MM-DD so the import never doubts it; a date typed as text is left as typed.
const isoDate = (v: string) => v.replace(/^(\d{2})\/(\d{2})\/(\d{4})(?=$| )/, '$3-$1-$2');

/**
 * LibreOffice's own CSV export, every sheet to a file of its own named after the sheet ("in-Sheet name.csv"), written
 * in sheet order. Options, in LibreOffice's order: comma, double quote, UTF-8, from row 1, standard columns, en-US,
 * quote all text, detect special numbers, values as shown or plain, formulas or their values, keep spaces, every
 * sheet (-1).
 */
function readSheets(session: Session) {
  return (file: string, asShown = false, formulas = false) => session.one(async (): Promise<Sheet[]> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-sheets-'));
    try {
      const src = path.join(dir, `in${path.extname(file).toLowerCase()}`);
      fs.copyFileSync(file, src);
      const filter = `csv:Text - txt - csv (StarCalc):44,34,76,1,,1033,true,true,${asShown},${formulas},false,-1`;
      await session.start('--convert-to', filter, '--outdir', path.join(dir, 'out'), src);
      const out = path.join(dir, 'out');
      const files = fs.existsSync(out) ? fs.readdirSync(out).filter((f) => f.endsWith('.csv')) : [];
      if (!files.length) throw refusal(new Error('it could not be read as a spreadsheet'));
      // finer than milliseconds, so sheets written in one millisecond keep their order
      const at = (f: string) => fs.statSync(path.join(out, f), { bigint: true }).mtimeNs;
      const grid = (f: string) => {
        const csv = fs.readFileSync(path.join(out, f), 'utf8').replace(/^\uFEFF/, '');
        return parseCsv(csv, asShown ? undefined : isoDate);
      };
      return files
        .sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0))
        .map((f) => ({ name: f.replace(/^in-/, '').replace(/\.csv$/, ''), grid: grid(f) }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function exportWorkbook(
  start: (...args: string[]) => Promise<void>, extension: string, stageInput: (file: string) => void,
): Promise<Uint8Array> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-export-'));
  try {
    const file = path.join(dir, `export${extension}`);
    stageInput(file);
    const out = path.join(dir, 'out');
    await start('--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', out, file);
    return new Uint8Array(fs.readFileSync(path.join(out, 'export.xlsx')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function editWorkbook(session: Session) {
  return (file: string, sheet: string, steps: SheetEdit[]) => session.one(async (): Promise<Uint8Array> => {
    if (!looksRight(file)) throw new Error('the file is not what its name says');
    await session.ready();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-edit-'));
    try {
      const copy = path.join(dir, `log${path.extname(file).toLowerCase()}`);
      fs.copyFileSync(file, copy); // the file itself is never opened for writing here
      const done = path.join(session.user(), 'punchlist-done.txt');
      fs.rmSync(done, { force: true });
      const job = editJob(pathToFileURL(copy).href, sheet, steps);
      fs.writeFileSync(path.join(session.user(), 'punchlist-edit.txt'), job);
      await session.start('macro:///Standard.Punchlist.Edit');
      const note = fs.existsSync(done) ? fs.readFileSync(done, 'utf8').trim() : null;
      // `refused`: the macro ran and the file said no (a protected sheet, say), which it will say again
      if (note === null) throw new Error('nothing was reported');
      if (note !== 'ok') throw refusal(new Error(note.replace(/^failed: /, '') || 'it did not finish'));
      return new Uint8Array(fs.readFileSync(copy));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function readText(session: Session) {
  return (file: string) => session.one(async (): Promise<string> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-text-'));
    try {
      const src = path.join(dir, `in${path.extname(file).toLowerCase()}`);
      fs.copyFileSync(file, src);
      await session.start('--convert-to', 'txt:Text (encoded):UTF8', '--outdir', path.join(dir, 'out'), src);
      const out = path.join(dir, 'out', 'in.txt');
      if (!fs.existsSync(out)) throw new Error('it could not be read as a document');
      return fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function exportDocument(session: Session) {
  return (fodt: string) => session.one(async (): Promise<{ docx: Uint8Array; pdf: Uint8Array }> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-memo-'));
    try {
      const file = path.join(dir, 'memo.fodt');
      fs.writeFileSync(file, fodt);
      await session.start('--convert-to', 'docx:MS Word 2007 XML', '--outdir', dir, file);
      await session.start('--convert-to', 'pdf:writer_pdf_Export', '--outdir', dir, file);
      const read = (name: string) => new Uint8Array(fs.readFileSync(path.join(dir, name)));
      return { docx: read('memo.docx'), pdf: read('memo.pdf') };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** The converter for the LibreOffice at `soffice` (found by the one search in `soffice.ts`). */
export function libreOfficeConverter(o: { soffice: string; timeoutMs?: number; profile?: string }): Converter {
  const { soffice, timeoutMs = control.timings.convertWait } = o;
  const profile = o.profile ?? path.join(os.tmpdir(), 'punchlist-libreoffice');
  const session = openSession(soffice, timeoutMs, profile);
  return Object.assign(convertToPdf(session), {
    id: 'libreoffice',
    changes: listChanges(session),
    sheets: readSheets(session),
    workbook: (fods: string) =>
      session.one(() => exportWorkbook(session.start, '.fods', (file) => fs.writeFileSync(file, fods))),
    previewWorkbook: (file: string) => session.one(() =>
      exportWorkbook(session.start, shortExt(file), (copy) => fs.copyFileSync(file, copy))),
    edit: editWorkbook(session),
    document: exportDocument(session),
    text: readText(session),
  });
}
