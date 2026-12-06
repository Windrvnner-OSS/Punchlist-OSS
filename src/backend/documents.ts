/**
 * The document service on real folders.
 *
 * What it does: lists the files in a deal's folders, gives each one an id taken from its contents, keeps a small shared
 * record of each (where it is, how many pages, and later what the model said it is), uploads documents to the model
 * service's store when they are needed, and finds a file again when a citation is opened.
 *
 * PDFs go in as they are. Spreadsheets stay as they are and are shown as cells. Everything else is converted to PDF: that
 * PDF is what the model service is given and what the app shows, so a cited page and the page shown are the same page.
 * A file that will not convert is reported and is not indexed. Local source reads retain their PDFs until startup.
 *
 * Shared folder   docs-<install id>-<deal id>.jsonl          one line per thing learned about a document; every copy reads all of them
 *                 attachments/<deal id>/<install id>/<id>.<ext> files a person attached in the app, which are in no deal folder;
 *                                                             one attached on Home is under the person's own id (ownFilesId) in place of a deal's
 * Local folder    hashes.json                                 path, size and date → fingerprint, so a file is read once
 *                 folders.json                                where a deal's folders are on this PC, when not where the deal says
 *                 folder-rules.json                           what folders located here taught: this start of a path is that one on this PC
 */
import { docIdFor } from '../domain/documentId';
import { fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { pageOf } from '../domain/cite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { control } from '../control';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { failedAs, failedWith, ok, fail, rejected, type Result } from '../domain/result';
import type {
  DocumentService, DocumentRef, PageView, IndexTiming, FolderPlace, DocListing, DraftFamily,
} from '../ports';
import { candidates, profileCandidate, ruleFrom, rewrite, topsOf, key, deeper, type Rule, type DealFolder as MissingFolder } from '../domain/relink';
import type { Folder as DealFolder } from '../domain/model';
import type { Folder } from './logRepository';
import { BUSY_WAITS } from './nodeFolder';
import type { StoreKeeper, WantedDoc } from './storeKeeper';
import { pdfLook, pdfPages, shortExt, type Converter, type ConvertInfo, type ChangeList } from './convert';
import { pageTextReader } from './pageText';
import { openSheet, selectSheetRectangle } from './sheetRead';
import { documentFileView, retainDocumentPdf } from './documentFile';
import { isSheetName, parseCsv, sheetPart, windowsPath, type Sheet } from '../domain/sheets';
import { decodeText } from '../domain/textEncoding';
import { topWords } from './words';
import { countPages, countWords, type WordIndex } from './wordIndex';
import { indexedSheetText } from './indexedSheetText';
import { indexLog } from './indexingLog';
import { deckComments, DIRECT, officeNotes } from './officeText';
import { readDirect } from './directRead';
import {
  DocumentMeaning, findMatchingAttachment, type MeaningReads, meaningListingChanged, noteMeaningRead,
} from './documentMeaning';
import type { MeaningSearch } from './meaningSearch';
import { automaticFamilies } from './families';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { familyDraftRefs, familyListing } from './familyClues';
import { copyPlace, takeDescription, takeTimes, timesOf } from './placeTimes';
import { roomCache, roomPath, shownFolder, ATTACHED } from './roomPath';
import { insideRoot, needsNativeParentTraversal, physicalFolderRoot } from './insideRoot';
import { appendOwn, dealFiles, healOwn, wholeLines } from './ownFile';
import { sameRoomAs, type RoomMatch } from './sameRoom';
import { fileProperties, supportsFileProperties, type FileProperties } from './fileProperties';

/**
 * What is kept about a document. `pages` is set for everything shown as pages, and `via` names the converter that made
 * those pages when the file is not itself a PDF. `tracked` is how many tracked changes a Word file had when it was
 * indexed (absent for none). The PDF shows the changes as markup. `comments` counts document comments. `notes`
 * counts PowerPoint slides with notes. `words` holds the most-used words counted during indexing on this PC. A scan can
 * have an empty list. Records made before the app kept words omit the field. The model writes `summary` and
 * `keywords` when first asked to describe a document; most documents never have them. All three are what a document
 * is found by.
 * `undescribed` is there only while a document has no summary and the model has failed to give one: how many times,
 * and when last. It is shared, so that every PC counts the same tries and none starts again from nothing.
 *
 * A document whose file is no longer in the deal's folders stops being one of the deal's documents. Each PC says
 * which documents it has seen in its own copy of a folder, and says so again when one of them is no longer there. A
 * PC whose copy holds most of what is seen in the folder (limits.sameFolder) speaks for the PCs that have not read the folder for timings.folderIdle: what it does not find at a place has left
 * that place for them. A PC that has only part of a folder, or lacks a subfolder of it, takes away only what it had seen itself. A
 * document is gone once no PC sees it anywhere; it is back as soon as any PC sees it again.
 */
type WordSink = Pick<WordIndex, 'add'>;

export type FileTimes = { created?: number; modified?: number };
/** One place a document's file sits: the folder as the deal lists it, the path inside it, and the file's name there. */
export interface DocPlace {
  folder: string;
  rel: string;
  name: string;
  times?: Record<string, FileTimes>;
}
/**
 * `folder`, `rel` and `name` are the document's first place still seen; `copies` are the other places the same file (the same
 * bytes, so the same id) sits in the data room. A copy is the same document: indexed, read and sent once.
 */
export interface DocRecord extends DocPlace {
  docId: string;
  hash: string;
  copies?: DocPlace[];
  size: number;
  pages?: number;
  via?: string;
  tracked?: number;
  comments?: number;
  notes?: number;
  words?: string[];
  summary?: string;
  keywords?: string[];
  stated?: Review['stated'];
  properties?: FileProperties;
  undescribed?: { tries: number; at: string };
}
export interface Stated { page: number; quote: string }
export interface Review {
  summary: string;
  keywords: string[];
  stated?: { version?: Stated; date?: Stated };
}
export interface DocLine extends Partial<Pick<DocRecord,
  'hash' | 'name' | 'folder' | 'rel' | 'size' | 'pages' | 'via' | 'tracked' | 'comments' | 'notes'
  | 'words' | 'summary' | 'keywords' | 'stated'
>>, FileTimes {
  properties?: FileProperties;
  v: 1;
  pc: string;
  at: string;
  docId: string;
  tried?: number;
  gone?: boolean;
  /** this PC no longer finds the document at this place */
  left?: { folder: string; rel: string };
  /** this PC read the folder and the document is absent at a place only PCs idle past timings.folderIdle still see */
  cleared?: { folder: string; rel: string; by: string[] };
  /** this PC finished reading this folder (docId is '') */
  read?: string;
  /** with `read`: paths of folders this person may not open */
  shut?: string[];
  /** with `read`: paths of folders this PC opened that another PC could not */
  opened?: string[];
  /** an absent place seen only by idle PCs is cleared when another read a day later still finds it absent */
  missed?: { folder: string; rel: string };
}

/** How a candidate folder on this PC compares with a folder the deal already has: of `checked` recorded documents, `matched` are there. */
export interface FolderMatch { folder: string; matched: number; checked: number }

export interface DocumentsOptions {
  linksNow?: (dealId: string) => LinkRead[] | null;
  describeSoon?: (dealId: string, docIds: string[]) => void;
  shared: Folder; local: Folder;
  /** the shared folder's own path, for the attachments kept inside it */
  sharedPath: string;
  installId: string;
  /** the deal's folders, as its record lists them */
  folders: (dealId: string) => Promise<string[]>;
  /** this person's home folder, where a folder under another person's Windows profile is looked for (os.homedir() when left out) */
  home?: string;
  /** the same, read at once; null when the deal cannot be read. A document in none of them is left out of checks and questions */
  foldersNow?: (dealId: string) => string[] | null;
  keeper: StoreKeeper;
  /** called once when a deal's folders have all been indexed */
  /** `forCheck`: a check of everything is about to start and reads what this run found, so the first pass waits for that check */
  onIndexed?: (dealId: string, how?: { forCheck?: boolean }) => void;
  /** this PC's index of every word in each document; without it documents are found by their most-used words only */
  index?: WordIndex;
  meaning?: MeaningSearch;
  /** Turns a page-shaped file into a PDF. Without one, only PDFs and spreadsheets can be indexed. */
  convert?: Converter;
  /** a folder on this PC for PDFs being converted, and for files while they are being indexed; needed with `convert` */
  workPath?: string;
  /** how many files are brought across from the data room at a time while indexing (default 3, or `indexAtOnce` in this PC's settings.json) */
  atOnce?: number;
  /** how long a folder's listing must stay the same before what changed in it is read: a file still being copied in is not read part-way (default 2 s) */
  settleMs?: number;
  clock?: () => string;
}

/** a day in milliseconds: a PC says it read a folder at most once a day when nothing is new */
const DAY = 24 * 60 * 60 * 1000;
/**
 * Housekeeping files of the operating system and Office, also those Windows keeps at a drive's root, which a person may
 * not open: not documents, so left out. Every other file is read, dot-named and empty ones included.
 */
const SKIP = /^~\$|^(\.ds_store|thumbs\.db|desktop\.ini|\$recycle\.bin|system volume information)$/i;

function isDir(file: string | null): boolean {
  try {
    return file !== null && fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Dot-named folders and housekeeping do not establish presence. The walk still indexes inside dot-named folders. */
function idle(parent: string, name: string): boolean {
  return SKIP.test(name) || (name.startsWith('.') && isDir(insideRoot(parent, name)));
}

const size = (bytes: number) => (!bytes ? '0 KB' : bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1e3)) + ' KB');
const tick = () => new Promise<void>((r) => setImmediate(r));
const PDF = /\.pdf$/i;
/** shown and sent as pages: everything that is not a spreadsheet */
const paged = (name: string) => !isSheetName(name);
const pdfName = (name: string) => (PDF.test(name) ? name : `${name}.pdf`);

async function previewPdf(name: string, bytes: Uint8Array, convert?: Converter): Promise<Uint8Array> {
  if (!convert) throw new Error('No document converter is available');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-preview-'));
  try {
    const source = path.join(work, `source${shortExt(name)}`);
    fs.writeFileSync(source, bytes);
    const pdf = await convert(source, work, 'preview.pdf', undefined, name);
    return fs.readFileSync(pdf);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
/** errors that say a folder may not be opened by this person: that folder's trouble, not the data room's */
const NO_ENTRY = ['EACCES', 'EPERM'];
/** each folder's names, kept for one pass over many places: a file where a folder was, a folder this person may not open, or one that could not be listed */
type Lists = Map<string, string[] | 'file' | 'shut' | null>;
/** errors that are one file's own trouble (it is locked, or may not be opened), not the data room's: as indexing takes them */
const ONE_FILE = ['EACCES', 'EPERM', 'EBUSY'];
// a locked file is waited for with BUSY_WAITS, a second or so in all, as a save waits for a busy file
/** a file that stayed locked for the whole wait is read once each for this long, then waited for again, so it costs one wait every 10 seconds */
const REST_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A file found under a folder: where it is, its place from the folder's top, and its size and date. `unreadable` is the
 * code of the error that stopped its details being read (locked, not allowed, or a share failing for it): it is still
 * listed, with no size or date, so that indexing names it instead of dropping it.
 */
export interface Listed {
  abs: string;
  rel: string;
  size: number;
  mtimeMs: number;
  birthtimeMs?: number;
  unreadable?: string;
}

/**
 * Every file under a folder, in a fixed order; housekeeping files (SKIP) are left out. Read without holding up
 * everything else this process does: the look at an indexed deal's folders runs on a timer, on a data room of thousands
 * of files over a network drive. `failed`, when given, is filled with the folders that could not be listed, and the
 * code of the error each gave: the listing is then not the whole of what is there.
 */
export async function walk(dir: string, failed?: { dir: string; code: string }[]): Promise<Listed[]> {
  const out: Listed[] = [];
  const into = async (folder: string, rel: string) => {
    let entries: fs.Dirent[] = [];
    let onDisk = folder;
    try {
      if (!rel && needsNativeParentTraversal(folder)) onDisk = await fs.promises.realpath(folder);
      entries = await fs.promises.readdir(onDisk, { withFileTypes: true });
    } catch (error) {
      // Callers classify errors against the selected root, not its physical spelling.
      failed?.push({ dir: rel ? path.join(dir, rel) : dir, code: (error as { code?: string })?.code ?? '' });
      return;
    }
    const kept = entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).filter((e) => !SKIP.test(e.name));
    // the files of one folder are looked at a few dozen at a time; their order in the listing stays the folder's order
    const stats = new Map<string, fs.Stats>();
    const unreadable = new Map<string, string>();
    // a symbolic link is looked at through to what it points at: a file is a file, anything else is named
    const files = kept.filter((e) => e.isFile() || e.isSymbolicLink());
    for (let i = 0; i < files.length; i += 32) {
      await Promise.all(files.slice(i, i + 32).map(async (e) => {
        try {
          const st = await fs.promises.stat(path.join(onDisk, e.name));
          if (st.isFile()) stats.set(e.name, st);
          else unreadable.set(e.name, st.isDirectory() ? 'EISDIR' : 'UNKNOWN');
        } catch (err) {
          const code = (err as { code?: string })?.code ?? '';
          // ENOENT on a file is gone since it was listed; on a link it is a link to nothing
          if (code !== 'ENOENT' || e.isSymbolicLink()) unreadable.set(e.name, code || 'UNKNOWN');
        }
      }));
    }
    for (const e of kept) {
      const abs = path.join(onDisk, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await into(abs, r);
      else {
        const st = stats.get(e.name);
        const code = unreadable.get(e.name);
        if (st) {
          out.push({ abs, rel: r, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs });
        }
        else if (code) out.push({ abs, rel: r, size: 0, mtimeMs: 0, unreadable: code });
      }
    }
  };
  await into(dir, '');
  return out;
}
/** the folders of `failed` inside `dir` that this person may not open: that folder's trouble, not the data room's */
const shutIn = (dir: string, failed: { dir: string; code: string }[]) => {
  return failed.filter((x) => x.dir !== dir && NO_ENTRY.includes(x.code));
};
/** Fingerprint of the paths, sizes and times from one listing (#1800). */
export function listingPrint(files: Pick<Listed, 'rel' | 'size' | 'mtimeMs' | 'birthtimeMs'>[]): string {
  const lines = files.map(({ rel, size, mtimeMs, birthtimeMs }) =>
    `${rel}\u0000${size}\u0000${mtimeMs}\u0000${birthtimeMs ?? 0}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
}
export const hashBytes = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function readIndexedBytes(file: string, record: DocRecord): Promise<Result<Buffer>> {
  const bytes = await fs.promises.readFile(file);
  if (hashBytes(bytes) !== record.hash) {
    return fail({ kind: 'conflict', message: `${record.name} changed since it was indexed.` });
  }
  return ok(bytes);
}

/** #1766: the verified bytes saved beside the original's name, so a conversion cannot read a later save of the file. */
async function stageVerifiedBytes(directory: string, file: string, bytes: Uint8Array) {
  fs.mkdirSync(directory, { recursive: true });
  const stage = fs.mkdtempSync(path.join(directory, 'snapshot-'));
  const staged = path.join(stage, path.basename(file));
  const remove = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    await fs.promises.writeFile(staged, bytes);
    return { staged, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

export { docIdFor } from '../domain/documentId';

/** A call that threw: the Punchlist folder is full or out of reach, with the text of what was thrown (#1646). */
const folderFailure = (error: unknown) => ((error as { code?: string }).code === 'ENOSPC'
  ? failedAs('storageFull', 'The Punchlist folder is full', error)
  : failedAs('unreachable', 'The Punchlist folder could not be reached', error));

type Serially = <T>(run: () => Promise<T>) => Promise<T>;

/** The content counts carried by a document journal entry. */
function contentCounts(record: Pick<DocRecord, 'tracked' | 'comments' | 'notes'>) {
  return {
    ...(record.tracked !== undefined ? { tracked: record.tracked } : {}),
    ...(record.comments ? { comments: record.comments } : {}),
    ...(record.notes ? { notes: record.notes } : {}),
  };
}

/** A document's tracked changes as `read` lists them, kept by its id; a listing that throws keeps its text (#1646). */
async function listChanges(
  kept: Map<string, ChangeList>,
  docId: string,
  name: string,
  read: { list: (file: string) => Promise<ChangeList>; file: string; serially: Serially },
): Promise<Result<ChangeList>> {
  try {
    const changes = await read.serially(() => read.list(read.file));
    kept.set(docId, changes);
    if (kept.size > 50) kept.delete(kept.keys().next().value as string);
    return ok(changes);
  } catch (error) {
    return failedWith(`The changes in ${name} could not be read`, error);
  }
}

/** A spreadsheet's page as the file shows it now; one that cannot be opened keeps the thrown text (#1646). */
async function sheetView(name: string, loc: string, read: () => Promise<Sheet[]>): Promise<Result<PageView>> {
  try {
    return ok({ kind: 'sheet', name, ...sheetPart(await read(), loc) });
  } catch (error) {
    return failedWith(`${name} could not be opened`, error);
  }
}

/**
 * A document's PDF, converted if need be. A different converter is a settled refusal whose thrown text only says the
 * same, so it is kept as it is; any other failure keeps its text (#1646).
 */
async function pdfFor(name: string, differs: boolean, make: () => Promise<string>): Promise<Result<string>> {
  try {
    return ok(await make());
  } catch (error) {
    const here = `${name} was indexed with a different converter than this PC has, so it can’t be shown here`;
    if (differs) return fail({ kind: 'notFound', message: here });
    return failedAs('notFound', `${name} could not be converted to PDF on this PC, so it can’t be shown here`, error);
  }
}

const localFolderStyle = process.platform === 'win32' ? 'win32' : 'posix';

function checkFolderPaths(paths: readonly string[]): Result<void> {
  return paths.every((path) => isFullDataRoomPath(path, localFolderStyle))
    ? ok(undefined)
    : fail(rejected(fullDataRoomPathMessage));
}

/** Include the rules taught by saved local placements. The destination uses this PC's path grammar. */
function rulesHere(rules: Rule[], places: Record<string, Record<string, string>>): Rule[] {
  const all = [...rules];
  for (const byFolder of Object.values(places)) {
    for (const [folder, local] of Object.entries(byFolder)) {
      const learned = ruleFrom(folder, local, localFolderStyle);
      if (!learned) continue;
      const known = all.some((rule) => key(rule.from) === key(learned.from)
        && key(rule.to, localFolderStyle) === key(learned.to, localFolderStyle));
      if (!known) all.push(learned);
    }
  }
  return all;
}

/** Check the supplied local root before the broader rule it teaches. */
function locateChoices(folder: string, top: string, local: string, taught: Rule | null): string[] {
  const direct = rewrite(folder, top, local, localFolderStyle);
  const learned = taught && rewrite(folder, taught.from, taught.to, localFolderStyle);
  return [direct, learned].filter((candidate): candidate is string => !!candidate);
}

export function nodeDocuments(o: DocumentsOptions) {
  const clock = o.clock ?? (() => new Date().toISOString());
  const attachments = path.join(o.sharedPath, 'attachments');

  // ---- where a deal's folders are on this PC
  let places: Record<string, Record<string, string>> = {};
  try { places = JSON.parse(o.local.read('folders.json') ?? '{}'); } catch { /* none set */ }
  const localOf = (dealId: string, folder: string) => places[dealId]?.[folder] ?? folder;
  /**
   * A folder that opens and holds nothing but files the system keeps for itself: emptied, or a network drive not connected,
   * which cannot be told apart. As `spot` takes a deal folder, only its own names count. Read only up to the first
   * name that counts, so a folder of thousands of files on a slow drive costs one read of its start.
   */
  const readsEmpty = (p: string) => {
    let dir: fs.Dir | undefined;
    try { dir = fs.opendirSync(p); for (let e = dir.readSync(); e; e = dir.readSync()) if (!idle(p, e.name)) return false; return true; }
    catch { return false; }
    finally { try { dir?.closeSync(); } catch { /* already closed */ } }
  };
  /** whether a deal has documents recorded in one of its folders: only then can that folder reading as empty hold any back */
  const holds = (dealId: string, folder: string) => { for (const d of records(dealId).values()) if (d.folder === folder) return true; return false; };
  /** a deal folder that is here to read: it opens, and holds something or had nothing recorded in it to hold */
  const here = (dealId: string, folder: string, p: string) => isDir(p) && (!holds(dealId, folder) || !readsEmpty(p));
  // what folders located on this PC taught, kept so a deal added later is found without asking
  let rules: Rule[] = [];
  try { const r = JSON.parse(o.local.read('folder-rules.json') ?? '[]'); if (Array.isArray(r)) rules = r.filter((x) => typeof x?.from === 'string' && typeof x?.to === 'string'); } catch { /* none kept */ }
  const savePlaces = () => o.local.write('folders.json', JSON.stringify(places));

  const changeLists = new Map<string, ChangeList>();             // a document's id is its contents, so its changes never change

  // ---- conversion: made when needed, removed when done with
  const open: string[] = [];                                    // converted PDFs a person has opened, oldest first
  // the converter works on one file at a time: a second conversion asked for meanwhile (a document opened while indexing runs) waits its turn
  let converting: Promise<unknown> = Promise.resolve();
  const oneConversion = <T>(fn: () => Promise<T>): Promise<T> => { const p = converting.then(fn, fn); converting = p.catch(() => undefined); return p; };
  // Sweep indexing files and retained source PDFs left by the previous session.
  const inbox = o.workPath ? path.join(o.workPath, 'in') : null;
  const sourcePdfs = o.workPath ? path.join(o.workPath, 'source-pdfs') : null;
  for (const directory of [inbox, sourcePdfs]) {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
  let asked = o.atOnce; if (asked === undefined) { try { const n = JSON.parse(o.local.read('settings.json') ?? '{}').indexAtOnce; if (typeof n === 'number') asked = n; } catch { /* not set */ } }
  const atOnce = Math.max(1, Math.min(16, Math.floor(asked ?? 3)));
  async function asPdf(
    d: { docId: string; name: string; via?: string }, at: string, info?: ConvertInfo, retained = false,
  ): Promise<string> {
    if (PDF.test(d.name)) return at;
    if (!o.convert || !o.workPath) throw new Error('no converter');
    // Pages must use the converter that indexed the document.
    if (d.via !== undefined && d.via !== o.convert.id) {
      throw new Error(`${d.name} was indexed with a different converter (${d.via}) than this PC has (${o.convert.id})`);
    }
    const convert = o.convert;
    const make = (directory: string) => convert(at, directory, `${d.docId}.pdf`, info, d.name);
    return convertDocumentPdf(d, o.workPath, make, retained, info);
  }

  async function convertDocumentPdf(
    d: { docId: string; name: string }, workPath: string, make: (directory: string) => Promise<string>,
    retained: boolean, info?: ConvertInfo,
  ): Promise<string> {
    const work = retained ? sourcePdfs : workPath;
    const out = pageFile(d.docId, work);
    if (!work || !out) throw new Error(`${d.name} has an id that is not a file name`);
    // #1766: The conversion and publication run in one queue, using a staging path discard cannot reach.
    if (retained) return oneConversion(() => retainDocumentPdf(out, make));
    fs.mkdirSync(work, { recursive: true });
    if (fs.existsSync(out) && !info) return out;
    return oneConversion(() => make(work));
  }
  /**
   * The PDF a document is shown and sent as. A Word or PowerPoint file indexed from its text has no pages yet: the first
   * time it is converted, its page count (and the converter, and its count of tracked changes) is recorded for every PC.
   */
  async function pdfOf(dealId: string, d: DocRecord, at: string, retained = false): Promise<string> {
    if (retained) return asPdf(d, at, undefined, true);
    if (d.pages !== undefined || PDF.test(d.name)) return asPdf(d, at);
    const info: ConvertInfo = {}; const pdf = await asPdf(d, at, info);
    try {
      const pages = await pdfPages(fs.readFileSync(pdf));
      const via = o.convert?.id;
      say(dealId, {
        docId: d.docId, pages, via,
        ...contentCounts({ tracked: info.tracked || undefined, comments: d.comments || info.comments }),
      });
    }
    catch (e) { if (pdf !== at) discard(d.docId); throw e; }
    return pdf;
  }
  /** where a document's pages are made, or null for an id of a record that leads out of the work folder (#1156) */
  const pageFile = (docId: string, directory: string | null | undefined = o.workPath) =>
    directory ? insideRoot(directory, `${docId}.pdf`) : null;
  const discard = (docId: string) => {
    const file = pageFile(docId);
    if (file !== null && !open.includes(docId)) fs.rmSync(file, { force: true });
  };

  // ---- fingerprints: a file is read once, and again only if its size or date changes
  let hashes: Record<string, { size: number; mtimeMs: number; hash: string }> = {};
  try { hashes = JSON.parse(o.local.read('hashes.json') ?? '{}'); } catch { /* worked out again */ }
  // The whole list is written now and then (it can be long). In between, each fingerprint is added as one line to a short
  // file beside it as soon as it is worked out, so that closing the app part-way loses none: the lines are read back at the
  // next start, and the file is emptied whenever the whole list is written.
  try { for (const line of (o.local.read('hashes-new.jsonl') ?? '').split('\n')) { if (!line) continue; const [abs, size, mtimeMs, hash] = JSON.parse(line) as [string, number, number, string]; if (typeof abs === 'string' && typeof hash === 'string') hashes[abs] = { size, mtimeMs, hash }; } } catch { /* a line cut short by a close: the rest stand */ }
  const learned = (abs: string, size: number, mtimeMs: number, hash: string) => { hashes[abs] = { size, mtimeMs, hash }; unsaved++; try { o.local.append('hashes-new.jsonl', JSON.stringify([abs, size, mtimeMs, hash]) + '\n'); } catch { /* worked out again next time */ } };
  let unsaved = 0; const saveHashes = (force = false) => { if (!unsaved || (!force && unsaved < 200)) return; unsaved = 0; try { o.local.write('hashes.json', JSON.stringify(hashes)); o.local.write('hashes-new.jsonl', ''); } catch { /* worked out again next time */ } };
  // ---- where indexing stopped: how far each folder of a deal had got, kept on this PC while a run is unfinished, so that a
  // session that ended part-way (or a run that failed) can still say where it left off. An entry goes when its folder finishes.
  let stoppedAt: Record<string, Record<string, DealFolder & { finished?: boolean }>> = {};   // `finished`: the run that covered this folder got to its end
  /** why a deal's last run broke, in words for a person, while this session knows it */
  const brokeWhy = new Map<string, string>();
  try { stoppedAt = JSON.parse(o.local.read('indexing.json') ?? '{}'); } catch { /* nothing remembered */ }
  const saveStopped = () => { try { o.local.write('indexing.json', JSON.stringify(stoppedAt)); } catch { /* only the count shown after a restart is lost */ } };
  // ---- what each folder held when a run last read all of it (`listingPrint`), so that a later look can tell at once whether
  // anything was added, changed or removed since. Kept on this PC: each PC reads its own copy of the data room.
  let printed: Record<string, Record<string, string>> = {};
  try { printed = JSON.parse(o.local.read('listings.json') ?? '{}'); } catch { /* read again in full at the next look */ }
  const savePrinted = () => { try { o.local.write('listings.json', JSON.stringify(printed)); } catch { /* the next look reads the folder again in full */ } };
  /** `failed`, when given, is told the code of the error that stopped the reading */
  function hashOf(abs: string, st?: { size: number; mtimeMs: number }, failed?: { code?: string }): string | null {
    try {
      const s = st ?? fs.statSync(abs); const had = hashes[abs];
      if (had && had.size === s.size && had.mtimeMs === s.mtimeMs) return had.hash;
      const h = createHash('sha256'); const fd = fs.openSync(abs, 'r'); const buf = Buffer.alloc(1 << 20);
      try { for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
      const hash = h.digest('hex'); learned(abs, s.size, s.mtimeMs, hash); return hash;
    } catch (e) { if (failed) failed.code = (e as { code?: string })?.code ?? ''; return null; }
  }

  // ---- the shared records
  const mine = (dealId: string) => `docs-${o.installId}-${dealId}.jsonl`;
  const cache = new Map<string, { sizes: string; docs: Map<string, DocRecord>; sight: Sight; reads: Reads; shuts: Shuts }>();
  // a sync client's copy of a file set aside in a conflict is read too
  const filesOf = (dealId: string) => dealFiles(o.shared.list(), 'docs', dealId);
  const sizesOf = (names: string[]) => names.map((n) => `${n}:${o.shared.size(n)}`).join('|');
  /**
   * For each document, every place its file has been seen, and which PCs see it there now; and whether any PC has said it left a
   * place. A document is there while any PC sees it at any place; it is gone once no PC does.
   */
  type Places = Map<string, DocPlace & { by: Set<string>; first: string; /** when a PC first found no file here, since it was last seen here */ missed?: string }>;
  type Sight = Map<string, { places: Places; left: boolean }>;
  /** for each folder, when each PC last said anything about it: that it read it, or what it found there, part-way through a run included */
  type Reads = Map<string, Map<string, string>>;
  const noteRead = (reads: Reads, l: DocLine) => {
    const folder = l.read ?? l.folder ?? l.left?.folder ?? l.missed?.folder ?? l.cleared?.folder; if (folder === undefined) return;
    const by = reads.get(folder) ?? new Map<string, string>(); reads.set(folder, by); if ((by.get(l.pc) ?? '') < l.at) by.set(l.pc, l.at);
  };
  /** for each folder, the folders inside it that each PC could not open when it last finished reading it */
  type Shuts = Map<string, Map<string, { at: string; shut: string[]; opened: string[] }>>;
  const noteShut = (shuts: Shuts, l: DocLine) => { if (l.read === undefined) return; const by = shuts.get(l.read) ?? new Map<string, { at: string; shut: string[]; opened: string[] }>(); shuts.set(l.read, by); by.set(l.pc, { at: l.at, shut: l.shut ?? [], opened: l.opened ?? [] }); };
  /** whether a folder is one of these or inside one of them */
  const within = (shut: string[], rel: string) => shut.some((s) => s === rel || rel.startsWith(`${s}/`));
  /**
   * Of the folders other PCs said, in their latest reading, they may not open, those this PC can (it lists them, and they are
   * not behind one it may not open): what its reading takes in and speaks for. `top` is the deal folder on this PC.
   */
  const openedHere = (dealId: string, folder: string, top: string, mine: string[]) => {
    const others = new Set([...(both(dealId).shuts.get(folder) ?? new Map()).entries()].filter(([pc]) => pc !== o.installId).flatMap(([, x]) => x.shut));
    // a folder named by another PC that leads out of the deal folder is not looked at (#1156)
    const here = (r: string) => {
      const at = insideRoot(top, r);
      return at !== null && isDir(at);
    };
    return [...others].filter((r) => !within(mine, r) && here(r)).sort();
  };
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const placeKey = (folder: string, rel: string) => `${folder}\u0000${rel}`;
  /**
   * Whether a document's most-used words, read again, are to be saved: when none were saved, or when this PC's index is
   * rebuilt and the words now differ from those saved under older rules (#1147). An empty list never replaces saved
   * words, since text that gave words before gives some still: none means the read failed (`readSheetWords`).
   */
  const wordsChanged = (saved: string[] | undefined, now: string[] | undefined) =>
    now !== undefined && (saved === undefined || (now.length > 0 && !sameList(saved, now)));
  const seers = (sg: { places: Places } | undefined) => { const by = new Set<string>(); for (const p of sg?.places.values() ?? []) for (const pc of p.by) by.add(pc); return by; };
  function apply(docs: Map<string, DocRecord>, sight: Sight, l: DocLine) {
    const d = docs.get(l.docId) ?? ({ docId: l.docId, hash: '', name: '', folder: '', rel: '', size: 0 } as DocRecord);
    const sg = sight.get(l.docId) ?? { places: new Map(), left: false }; sight.set(l.docId, sg);
    if (l.rel !== undefined && l.folder !== undefined) {
      const k = placeKey(l.folder, l.rel); const p = sg.places.get(k) ?? { folder: l.folder, rel: l.rel, name: l.name ?? path.basename(l.rel), by: new Set<string>(), first: l.at };
      if (l.name) p.name = l.name;
      p.by.add(l.pc);
      delete p.missed;
      takeTimes(p, l);
      sg.places.set(k, p);
    }
    if (l.left) { sg.places.get(placeKey(l.left.folder, l.left.rel))?.by.delete(l.pc); sg.left = true; }
    if (l.cleared) { const p = sg.places.get(placeKey(l.cleared.folder, l.cleared.rel)); for (const pc of l.cleared.by ?? []) p?.by.delete(pc); if (p) delete p.missed; sg.left = true; }      // until one of them sees it there again
    if (l.missed) { const p = sg.places.get(placeKey(l.missed.folder, l.missed.rel)); if (p && !p.missed) p.missed = l.at; }
    if (l.gone) { for (const p of sg.places.values()) p.by.delete(l.pc); sg.left = true; }      // an older line: it left every place this PC had seen it at
    if (l.rel !== undefined && l.folder !== undefined) {
      Object.assign(d, {
        hash: l.hash ?? d.hash,
        size: l.size ?? d.size,
        ...(l.pages !== undefined ? { pages: l.pages } : {}),
        ...(l.via !== undefined ? { via: l.via } : {}),
        ...contentCounts(l),
        ...(l.words !== undefined ? { words: l.words } : {}),
        ...(l.properties !== undefined ? { properties: l.properties } : {}),
      });
    }
    // its pages, made when it was first converted after indexing (a Word or PowerPoint file is indexed from its text): said with no place, since it is not about where it is
    else if (l.pages !== undefined) Object.assign(d, {
      pages: l.pages, ...(l.via !== undefined ? { via: l.via } : {}), ...contentCounts(l),
    });
    // where it is: its first place still seen, and the others as copies; with none seen, the last place it was seen at
    const seen = [...sg.places.values()].filter((p) => p.by.size).sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : placeKey(a.folder, a.rel) < placeKey(b.folder, b.rel) ? -1 : 1));
    const main = seen[0] ?? (l.rel !== undefined && l.folder !== undefined ? sg.places.get(placeKey(l.folder, l.rel)) : undefined);
    if (main) {
      Object.assign(d, copyPlace(main));
      if (!main.times) delete d.times;
    }
    const copies = seen.slice(1).map(copyPlace);
    if (copies.length) d.copies = copies;
    else delete d.copies;
    takeDescription(d, l);
    if (l.tried !== undefined && d.summary === undefined && l.tried >= (d.undescribed?.tries ?? 0)) d.undescribed = { tries: l.tried, at: l.at };     // a failed try to say what it is: the highest count, and when
    docs.set(l.docId, d);
  }
  const roomIn = roomCache();
  /** the name the deal's attached folder is shown by (#1678) */
  const roomOf = (dealId: string) => roomIn(both(dealId), () => records(dealId).values());
  /** every line about a deal's documents, from every copy of the app, put in one order and combined */
  function all(dealId: string): Map<string, DocRecord> { return both(dealId).docs; }
  function both(dealId: string): { docs: Map<string, DocRecord>; sight: Sight; reads: Reads; shuts: Shuts } {
    healOwn(o.shared, o.local, mine(dealId));
    const names = filesOf(dealId); const sizes = sizesOf(names); const had = cache.get(dealId); if (had && had.sizes === sizes) return had;
    const lines: DocLine[] = []; const seen = new Set<string>();             // a line in a file and in a conflict copy of it counts once
    for (const n of names) { for (const raw of wholeLines(o.shared.read(n) ?? '', 0, seen)) { try { const x = JSON.parse(raw) as DocLine; if (x?.v === 1 && typeof x.docId === 'string' && typeof x.at === 'string') lines.push(x); } catch { /* a damaged line is left out */ } } }
    lines.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : 0));
    const docs = new Map<string, DocRecord>(); const sight: Sight = new Map(); const reads: Reads = new Map(); const shuts: Shuts = new Map(); for (const l of lines) { noteRead(reads, l); noteShut(shuts, l); if (l.read === undefined) apply(docs, sight, l); }
    const made = { sizes, docs, sight, reads, shuts }; cache.set(dealId, made); return made;
  }
  /** no PC sees its file any more */
  const isGone = (sight: Sight, docId: string) => {
    const seen = sight.get(docId);
    return !!seen && seen.left && seers(seen).size === 0;
  };
  /** whether this PC has said it sees the document at this place, and still does */
  const seenHereAt = (dealId: string, docId: string, folder: string, rel: string) => !!both(dealId).sight.get(docId)?.places.get(placeKey(folder, rel))?.by.has(o.installId);
  /** the documents of a deal: those whose file is known (a review can arrive before the line that says where its document is) and has not gone */
  function records(dealId: string): Map<string, DocRecord> {
    // All visibility checks in one collection use the same journal snapshot.
    const { docs, sight } = both(dealId);
    const out = new Map<string, DocRecord>();
    for (const [id, document] of docs) {
      if (document.name && !isGone(sight, id)) out.set(id, document);
    }
    return out;
  }
  /** #1802: A gone draft still has the last recorded name, place and clues. */
  function goneRecords(dealId: string): DocRecord[] {
    const { docs, sight } = both(dealId);
    const kept = onDeal(dealId);
    return [...docs.values()].filter((record) => record.name && isGone(sight, record.docId) && kept(record));
  }

  function familyRecords(dealId: string) {
    const live = [...records(dealId).values()].filter(onDeal(dealId));
    const gone = goneRecords(dealId);
    const drafts = [
      ...live.map((record) => ({ docId: record.docId, path: roomPath(record) })),
      ...gone.map((record) => ({ docId: record.docId, path: roomPath(record), gone: true })),
    ];
    const applied = applyFamilyLinks(automaticFamilies(drafts), drafts, o.linksNow?.(dealId) ?? []);
    const byId = new Map([...live, ...gone].map((record) => [record.docId, record]));
    return { ...applied, byId };
  }
  /**
   * The first place of a document that is in a folder the deal still has, or was attached; none when it has no
   * such place. A folder a person took off the deal stops feeding checks and questions; its documents stay known,
   * so findings already made still open them.
   */
  const keptPlaceOf = (dealId: string) => {
    const now = o.foldersNow?.(dealId);
    if (!now) return (d: DocRecord): DocPlace => d;
    const have = new Set(now.map(windowsPath));
    const kept = (p: DocPlace) => p.folder === ATTACHED || have.has(windowsPath(p.folder));
    return (d: DocRecord): DocPlace | undefined => [d, ...(d.copies ?? [])].find(kept);
  };
  /** Whether a document is in a folder the deal still has, at any of its places, or was attached. */
  const onDeal = (dealId: string) => {
    const keptPlace = keptPlaceOf(dealId);
    return (d: DocRecord) => !!keptPlace(d);
  };
  /** a record as the document listing gives it: where its first place on the deal is, and its pages when it has them */
  const asListing = (r: DocRecord, place: DocPlace, room: string): DocListing => ({
    docId: r.docId,
    name: place.name,
    folder: shownFolder(place, room),
    ...(r.pages !== undefined ? { pages: r.pages } : {}),
  });
  /** the listing of a deal's documents that are still on it (#1616) */
  const listOnDeal = (dealId: string): DocListing[] => {
    const keptPlace = keptPlaceOf(dealId);
    const room = roomOf(dealId);
    return [...records(dealId).values()].flatMap((r) => {
      const place = keptPlace(r);
      return place ? [asListing(r, place, room)] : [];
    });
  };
  const known = (dealId: string, docId: string): DocRecord | undefined => { const d = all(dealId).get(docId); return d?.name ? d : undefined; };
  function say(dealId: string, line: Omit<DocLine, 'v' | 'pc' | 'at'>) {
    const before = both(dealId); const full: DocLine = { v: 1, pc: o.installId, at: clock(), ...line };
    appendOwn(o.shared, o.local, mine(dealId), JSON.stringify(full) + '\n');                 // the local copy first, so the shared one can be put back if the sync client loses lines
    noteRead(before.reads, full); noteShut(before.shuts, full); if (full.read === undefined) apply(before.docs, before.sight, full); cache.set(dealId, { sizes: sizesOf(filesOf(dealId)), docs: before.docs, sight: before.sight, reads: before.reads, shuts: before.shuts });       // its own line is the newest: no need to read everything again
  }

  // ---- where a document is on this PC
  /**
   * Find the closed folder when every data-room place of a document is behind one.
   * List each folder once without looking at or reading the files.
   */
  function shut(dealId: string, docIds: string[]): Map<string, string> {
    const docs = all(dealId);
    const lists: Lists = new Map();
    const out = new Map<string, string>();
    const names = (root: string, dir: string) => {
      if (!lists.has(dir)) {
        try {
          lists.set(dir, fs.readdirSync(dir));
        } catch (error) {
          const code = (error as { code?: string })?.code ?? '';
          lists.set(dir, dir !== root && NO_ENTRY.includes(code) ? 'shut' : null);
        }
      }
      return lists.get(dir) ?? null;
    };
    const closedOn = (place: { folder: string; rel: string }) => {
      const root = physicalFolderRoot(localOf(dealId, place.folder));
      if (root === null) return null;
      let dir = root;
      const on: string[] = [];
      for (const part of place.rel.split('/').slice(0, -1)) {
        const listed = names(root, dir);
        if (listed === 'shut') return on.join('/');
        if (!Array.isArray(listed) || !listed.includes(part)) return null;
        dir = path.join(dir, part);
        on.push(part);
      }
      return names(root, dir) === 'shut' ? on.join('/') : null;
    };
    for (const id of docIds) {
      const doc = docs.get(id);
      if (!doc) continue;
      const closed = [doc, ...(doc.copies ?? [])].filter(({ folder }) => folder !== ATTACHED).map(closedOn);
      if (closed.length && closed.every((folder) => folder !== null)) out.set(id, closed[0] as string);
    }
    return out;
  }

  /** a record's place on this PC, or null when its `rel` leads out of the folder it is in (#1156) */
  const placeOf = (dealId: string, d: { folder: string; rel: string }) => {
    const root = d.folder === ATTACHED ? attachments : localOf(dealId, d.folder);
    return insideRoot(root, d.rel);
  };
  function matchingPlace(dealId: string, place: DocPlace, hash: string, failed?: { code?: string }): string | null {
    const at = placeOf(dealId, place);
    return at !== null && fs.existsSync(at) && hashOf(at, undefined, failed) === hash ? at : null;
  }
  /** #1804: A readable app attachment supplies the draft even when its data-room folders are closed. */
  function closedFamilyDrafts(dealId: string, docIds: string[]): Map<string, string> {
    const closed = shut(dealId, docIds);
    if (!closed.size) return closed;
    const docs = all(dealId);
    for (const id of closed.keys()) {
      const doc = docs.get(id);
      if (!doc) continue;
      if (findMatchingAttachment([doc, ...(doc.copies ?? [])], (place, failed) => matchingPlace(dealId, place, doc.hash, failed))) closed.delete(id);
    }
    return closed;
  }
  /**
   * What this PC can say, right now, of a file's place in one of the deal's folders:
   *   'there'   the file is at the place, with these contents;
   *   'left'    it is seen not to be: a folder on the way to it lists and does not name it (names are matched exactly, so a
   *             rename that changes only capitals counts), something else is at the place (another file, a folder, a broken
   *             link), or a name on the way is a file where a folder was;
   *   'unread'  the folder lists it, and the file is locked or may not be opened: it has not left, and a check waits for
   *             it (see `away`);
   *   'away'    it cannot tell: the deal's folder cannot be listed or reads as empty (a drive that dropped, a laptop away
   *             from it), as indexing takes it, a folder on the way cannot be listed, or the file fails to read in any other way;
   *   'shut'    a folder on the way, inside the deal's folder, may not be opened by this person (EACCES, EPERM), as indexing
   *             takes it: a check waits for the file as for 'away', and `shut` is told that folder, from the deal's folder.
   * Only 'left' is ever written down, so a folder that cannot be reached for a while takes no document out of the deal.
   * `lists` keeps each folder's names for one pass over many places.
   */
  function spot(dealId: string, p: { folder: string; rel: string }, hash: string, lists: Lists = new Map(), shut?: { rel?: string }): 'there' | 'left' | 'unread' | 'away' | 'shut' {
    const root = physicalFolderRoot(localOf(dealId, p.folder));
    if (root === null) return 'away';
    const at = insideRoot(root, p.rel);
    const names = (dir: string) => {
      if (!lists.has(dir)) { try { lists.set(dir, fs.readdirSync(dir)); } catch (e) { const code = (e as { code?: string })?.code ?? ''; lists.set(dir, code === 'ENOTDIR' ? 'file' : dir !== root && NO_ENTRY.includes(code) ? 'shut' : null); } }
      return lists.get(dir) ?? null;
    };
    // a place leading out of the folder is not looked at (#1156)
    if (at === null) return 'unread';
    const top = names(root); if (!Array.isArray(top) || !top.some((n) => !idle(root, n))) return 'away';
    let dir = root; const on: string[] = [];
    for (const part of p.rel.split('/')) {
      const ns = names(dir); if (ns === 'file') return 'left'; if (ns === 'shut') { if (shut) shut.rel = on.join('/'); return 'shut'; } if (!ns) return 'away';
      if (!ns.includes(part)) return 'left'; dir = path.join(dir, part); on.push(part);
    }
    // Its folder names it: what is there now? As indexing tells them apart, a file that is locked or may not be opened is
    // that one file's trouble ('unread'); any other failure is the data room not answering ('away').
    const why = (e: unknown) => { const code = (e as { code?: string })?.code ?? ''; return code === 'ENOENT' ? 'left' as const : ONE_FILE.includes(code) ? 'unread' as const : 'away' as const; };   // ENOENT: a broken link, or deleted just now
    let st: fs.Stats; try { st = fs.statSync(at); } catch (e) { return why(e); }
    if (!st.isFile()) return 'left';
    const failed: { code?: string } = {}; const h = hashOf(at, st, failed);
    return h === null ? why(failed) : h === hash ? 'there' : 'left';
  }
  /** files that stayed locked for a whole wait, and until when they are not waited for again */
  const resting = new Map<string, number>();
  /** a file's fingerprint; a file that is locked or may not be opened (a save, a sync or a virus scan holding it) is waited for a moment first */
  async function hashWaiting(abs: string): Promise<string | null> {
    const failed: { code?: string } = {}; let h = hashOf(abs, undefined, failed);
    if (h !== null || !ONE_FILE.includes(failed.code ?? '') || Date.now() < (resting.get(abs) ?? 0)) return h;
    for (const ms of BUSY_WAITS) {
      await sleep(ms); failed.code = undefined; h = hashOf(abs, undefined, failed);
      if (h !== null) { resting.delete(abs); return h; }
      if (!ONE_FILE.includes(failed.code ?? '')) return null;
    }
    resting.set(abs, Date.now() + REST_MS); return null;
  }
  async function recordMove(dealId: string, d: DocRecord, folder: string, file: Listed, updateRecord: boolean) {
    if (!updateRecord) return;
    try {
      const name = path.basename(file.abs);
      const properties = d.properties ?? await fileProperties(name, () => fs.readFileSync(file.abs));
      say(dealId, {
        docId: d.docId, hash: d.hash, size: d.size, name, folder, rel: file.rel,
        ...timesOf(file), ...fileReadingFields({ ...d, words: undefined, properties }),
      });
    } catch { /* found all the same */ }
  }
  function recordDeparture(dealId: string, d: DocRecord, state: ReturnType<typeof spot>, updateRecord: boolean) {
    if (!updateRecord || state !== 'left' || !seenHereAt(dealId, d.docId, d.folder, d.rel)) return;
    try {
      say(dealId, { docId: d.docId, left: { folder: d.folder, rel: d.rel } });
    } catch { /* said at the next indexing */ }
  }
  async function locate(dealId: string, d: DocRecord, updateRecord = true): Promise<string | null> {
    const at = placeOf(dealId, d);
    if (at !== null && fs.existsSync(at) && (await hashWaiting(at)) === d.hash) return at;
    // It is not where it was. It is said to have left that place (it may be at a copy's place, or moved) only when this PC
    // sees that it has: while the folder cannot be reached nothing is said, and the document is still the deal's.
    let shut = false;                                                           // in a folder this person may not open
    if (d.folder !== ATTACHED) {
      const now = spot(dealId, d, d.hash); if (now === 'there') return at;      // the folder came back between the two looks
      recordDeparture(dealId, d, now, updateRecord);
      shut = now === 'shut';
    }
    for (const c of d.copies ?? []) {
      const there = matchingPlace(dealId, c, d.hash);
      if (there !== null) return there;
    }
    // A file in a folder this person may not open has not moved, as far as anyone can tell: the data room is not searched for
    // it, which would list every folder and look at every file on each ask for one of its documents.
    if (shut) return null;
    // moved or renamed: look through the deal's folders for the same contents
    let folders: string[] = []; try { folders = await o.folders(dealId); } catch { /* none to look in */ }
    for (const folder of folders) for (const f of await walk(localOf(dealId, folder))) {
      if (f.unreadable || f.size !== d.size || hashOf(f.abs, f) !== d.hash) continue;
      await recordMove(dealId, d, folder, f, updateRecord);
      saveHashes(true); return f.abs;
    }
    saveHashes(true); return null;
  }
  /** what the store keeper needs to upload these documents, each as the PDF it is shown as; a document whose file cannot be found is left out */
  async function wanted(dealId: string, docIds: string[]): Promise<WantedDoc[]> {
    const docs = records(dealId); const out: WantedDoc[] = [];
    for (const id of docIds) {
      const d = docs.get(id); const at = d ? await locate(dealId, d) : null; if (!d || !at) continue;
      out.push(wantedAt(dealId, d, at));
    }
    return out;
  }

  /** #1739: Prepare an issues-list source without indexing or recording an attachment. */
  function wantedPreview({ docId, doc: name }: DocumentRef, bytes: Uint8Array): WantedDoc {
    const converted = paged(name) && !PDF.test(name);
    return {
      docId, name: converted ? pdfName(name) : name,
      read: () => converted ? oneConversion(() => previewPdf(name, bytes, o.convert)) : bytes,
    };
  }

  function wantedAt(dealId: string, doc: DocRecord, at: string): WantedDoc {
    const { docId, name } = doc;
    return {
      docId, name: paged(name) ? pdfName(name) : name,
      async read() {
        if (!paged(name)) return fs.readFileSync(at);
        const pdf = await pdfOf(dealId, doc, at);
        try {
          return fs.readFileSync(pdf);
        } finally {
          if (pdf !== at) discard(docId);
        }
      },
    };
  }

  /**
   * Is this folder on this PC the folder the deal has under that name? Up to 25 of the documents recorded there are looked
   * for at the same place inside it, with the same contents. Nothing recorded yet means nothing to check against (0 of 0).
   */
  function compare(dealId: string, folder: string, candidate: string): FolderMatch {
    const recs = [...records(dealId).values()].filter((d) => d.folder === folder).sort((a, b) => (a.rel < b.rel ? -1 : 1));
    const step = Math.max(1, Math.floor(recs.length / 25)); const sample = recs.filter((_, i) => i % step === 0).slice(0, 25); let matched = 0;
    for (const d of sample) {
      const at = insideRoot(candidate, d.rel);
      try {
        if (at !== null && fs.statSync(at).size === d.size && hashOf(at) === d.hash) matched++;
      } catch { /* not there */ }
    }
    saveHashes(true); return { folder, matched, checked: sample.length };
  }

  /** a spreadsheet's sheets: a .csv is text already; any other is read through LibreOffice */
  async function sheetsOf(at: string, asShown = false): Promise<Sheet[]> {
    if (/\.csv$/i.test(at)) return [{ name: 'Sheet1', grid: parseCsv(decodeText(fs.readFileSync(at))) }];
    if (!o.convert?.sheets) throw new Error('no converter');
    return o.convert.sheets(at, asShown);
  }
  /**
   * The words a document read as a PDF uses most, added to this PC's word index; undefined when its text could not be
   * read, which is not the same as having none (#1056).
   */
  function lookWords(dealId: string, docId: string, searchable: string[] | undefined, index: WordSink | undefined) {
    if (searchable === undefined) return undefined;
    index?.add(dealId, docId, countPages(searchable));
    return topWords(searchable.join('\n'));
  }
  /**
   * A paged document read as a PDF: its pages, its words (`lookWords`), and what converting it
   * said when it was converted. Throws when it cannot be turned into a PDF or opened.
   */
  async function readAsPdf(
    dealId: string, doc: { docId: string; name: string; via?: string }, file: string, index: WordSink | undefined,
  ) {
    const info: ConvertInfo = {};
    const pdf = await asPdf(doc, file, info);
    try {
      const look = await pdfLook(fs.readFileSync(pdf), Infinity);
      const converted = pdf !== file ? info : undefined;
      const units = look.texts && converted?.commentText ? [...look.texts, converted.commentText] : look.texts;
      return { pages: look.pages, words: lookWords(dealId, doc.docId, units, index), converted, units };
    } finally { if (pdf !== file) discard(doc.docId); }
  }
  const textAt = pageTextReader({
    record: (dealId, docId) => records(dealId).get(docId),
    locate,
    paged,
    pdfOf,
    discard,
    sheetsOf: (at) => sheetsOf(at, true),
    wordTextOf: o.convert?.text?.bind(o.convert),
  });
  /** Keep the converter and the counts the conversion supplied. */
  function convertedBy(read: FileRead, info: ConvertInfo): void {
    read.via = o.convert?.id;
    read.tracked = info.tracked || read.tracked;
    read.comments = read.comments || info.comments;
  }
  async function setSheetWords(at: string, dealId: string, docId: string, read: FileRead, index: WordSink | undefined) {
    const found = await indexedSheetText(at, dealId, docId, () => sheetsOf(at), index, o.meaning);
    read.words = found.words;
    read.embedSheet = found.embed;
    if (found.comments) read.comments = found.comments;
  }

  /**
   * The words a spreadsheet uses most; undefined when it could not be read, which is not the same as having none (it is
   * read again). A .csv is read a piece at a time, so the file is never held whole. Its words are counted twice, as
   * every other document's are: for this PC's index and for its `words` list.
   */
  async function readSheetWords(
    at: string, dealId: string, docId: string, read: FileRead, index: WordSink | undefined = o.index,
  ): Promise<void> {
    try {
      await setSheetWords(at, dealId, docId, read, index);
    } catch {
      read.words = undefined;
      read.textUnread = true;
    }
  }

  /** Spreadsheets are read after every other file, so a very large one cannot hold up the rest (#427). */
  function spreadsheetsLast<T extends { f: { abs: string } }>(list: T[]): T[] {
    const isSheet = (x: T) => !paged(path.basename(x.f.abs));
    return [...list.filter((x) => !isSheet(x)), ...list.filter(isSheet)];
  }
  /**
   * A file that is there but could not be read in this run (#427): it is named, and its folder's listing is not saved,
   * so the next look reads the folder again. The run's count of files not read is the number of names.
   */
  function noteUnread(names: string[], unreadAt: Set<string>, folderPath: string, rel: string) {
    names.push(rel);
    unreadAt.add(placeKey(folderPath, rel));
  }
  /**
   * What the next look compares with is the listing the run read: a file added while it ran is not in it, so that look
   * finds it. A folder with a file that could not be read today (open elsewhere, locked, a spreadsheet that would not
   * convert) keeps no listing, so the next look reads it again (#427).
   */
  function savePrints(
    dealId: string,
    found: { folder: DealFolder; files: Listed[] }[],
    unreadAt: Set<string>,
  ) {
    for (const { folder, files } of found) {
      const unreadHere = [...unreadAt].some((k) => k.startsWith(`${folder.path}\u0000`));
      if (unreadHere) delete printed[dealId]?.[folder.path];
      else (printed[dealId] ??= {})[folder.path] = listingPrint(files);
    }
    savePrinted();
  }
  /** What the run took, for the result and the line kept here. Attached sheets not read are not listed files (#427). */
  function timingOf(
    listed: number,
    brought: number,
    unreadListed: number,
    t: Pick<IndexTiming, 'bytes' | 'readMs' | 'workMs' | 'atOnce'> & { started: number },
  ): IndexTiming {
    const { started, ...rest } = t;
    return { files: listed, brought, known: listed - brought - unreadListed, totalMs: Date.now() - started, ...rest };
  }
  function noteTiming(dealId: string, timing: IndexTiming) {
    const { files, brought, bytes, readMs, workMs, atOnce } = timing;
    const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
    const perSecond = (readMs ? bytes / 1e6 / (readMs / 1000) : 0).toFixed(1);
    const count = (n: number) => n.toLocaleString('en-US');
    const line = `${clock()} ${dealId}: ${count(files)} file${files === 1 ? '' : 's'} in ${secs(timing.totalMs)}; `
      + `${count(brought)} read from the data room (${size(bytes)}) in ${secs(readMs)}, ${perSecond} MB/s, `
      + `${atOnce} at a time; ${secs(workMs)} converting and reading pages, waits included, in parallel with `
      + `the reading; ${count(timing.known)} already known\n`;
    try { o.local.write('indexing-last.txt', line); } catch { /* the times are a convenience */ }
  }

  /** what reading a file gave; `stuck`: it did not turn into pages; `unpageable`: it would not this time */
  interface FileRead {
    pages?: number;
    via?: string;
    tracked?: number;
    comments?: number;
    notes?: number;
    words?: string[];
    embedSheet?: (at?: string) => Promise<boolean>;
    stuck: boolean; unpageable: boolean; textUnread: boolean;
  }
  type ReadingFields = 'pages' | 'via' | 'tracked' | 'comments' | 'notes' | 'words' | 'properties';
  function fileReadingFields(record: Pick<DocRecord, ReadingFields>) {
    const { pages, via, words, properties } = record;
    return {
      ...(pages !== undefined ? { pages } : {}), ...(via !== undefined ? { via } : {}),
      ...contentCounts(record), ...(words !== undefined ? { words } : {}),
      ...(properties !== undefined ? { properties } : {}),
    };
  }

  /** #1800: Save changed file details, and retry properties whose original bytes could not be read. */
  async function keepIndexedPlace(
    dealId: string,
    line: Required<Pick<DocLine, 'docId' | 'hash' | 'name' | 'folder' | 'rel' | 'size'>>,
    details: { times: FileTimes; src: string; had: DocRecord | undefined; read: FileRead },
    folders: { told: Set<string>; unreadAt: Set<string> },
  ): Promise<void> {
    const { docId, folder, rel, name, size } = line;
    const { times, src, had, read } = details;
    const key = placeKey(folder, rel);
    const changed = !had || had.pages !== read.pages || had.size !== size || wordsChanged(had.words, read.words)
      || had.comments !== read.comments || had.notes !== read.notes
      || !seenHereAt(dealId, docId, folder, rel);
    const oldTimes = both(dealId).sight.get(docId)?.places.get(key)?.times?.[o.installId];
    const timeChanged = times.created !== oldTimes?.created || times.modified !== oldTimes?.modified;
    const needsProperties = had?.properties === undefined && supportsFileProperties(name);
    if (changed || timeChanged || needsProperties) {
      if (changed) folders.told.add(folder);
      const properties = needsProperties ? await fileProperties(name, () => fs.readFileSync(src)) : had?.properties;
      if (needsProperties && properties === undefined) folders.unreadAt.add(key);
      say(dealId, { ...line, ...fileReadingFields({ ...read, properties }), ...times });
    }
    await read.embedSheet?.();
  }

  /**
   * A file's pages and words, read from the PDF made of it (or itself) into `r`; throws for one that won't convert.
   * Pages whose text could not be read leave the words unread (#1056).
   */
  async function readPages(
    dealId: string, docId: string, name: string, src: string, via: string | undefined, r: FileRead,
    index: WordSink | undefined = o.index,
  ) {
    const read = await readAsPdf(dealId, { docId, name, ...(via !== undefined ? { via } : {}) }, src, index);
    if (read.converted) convertedBy(r, read.converted);
    r.pages = read.pages;
    r.words = read.words;
    r.textUnread = read.words === undefined;
    return read.units;
  }
  function readOfficeUnits(
    dealId: string, docId: string, name: string, src: string, read: FileRead, index: WordSink | undefined,
  ) {
    let units: readonly string[] | undefined;
    const handled = readDirect(index, dealId, docId, name, src, read, (text) => {
      units = text;
    });
    return handled ? { units } : undefined;
  }

  async function readOffice(
    dealId: string, docId: string, name: string, src: string, read: FileRead,
  ): Promise<boolean> {
    const readout = readOfficeUnits(dealId, docId, name, src, read, o.index);
    if (!readout) return false;
    await meaning.ingest(dealId, docId, readout.units);
    return true;
  }

  // Attachment pages are required for viewing. Direct Office text wins when that reader handles the file (#1823).
  async function readAttachmentPages(
    dealId: string, docId: string, name: string, at: string, read: FileRead, index: WordSink | undefined,
  ) {
    const paged = await readPages(dealId, docId, name, at, undefined, read, index);
    const office = DIRECT.test(name) ? readOfficeUnits(dealId, docId, name, at, read, index) : undefined;
    return office ? office.units : paged;
  }

  /**
   * Read a file's pages and words on this PC, as far as its record (`had`) lacks them or this PC's own index lacks the
   * document. `failed`: known from this session not to turn into pages. Shared by the folders' run and the files
   * attached in the app (#1147).
   */
  async function readFile(
    dealId: string, docId: string, name: string, src: string,
    had: DocRecord | undefined, failed: boolean,
  ): Promise<FileRead> {
    const r: FileRead = {
      pages: had?.pages, via: had?.via, ...contentCounts(had ?? {}), words: had?.words,
      stuck: false, unpageable: false, textUnread: false };
    // this PC keeps its own index, so it reads the words of every file in its copy once
    const unindexed = !!o.index && !o.index.has(dealId, docId);
    // Word and PowerPoint: the text is read from the file, and it is converted only when first sent or opened. One that
    // cannot be read so (damaged, or locked with a password) goes to the converter, which says whether it makes pages.
    const direct = DIRECT.test(name);
    const unread = r.words === undefined || unindexed || (o.meaning && await meaning.needs(dealId, docId));
    const readDirectly = direct && unread && await readOffice(dealId, docId, name, src, r);
    if (paged(name) && (direct ? unread && !readDirectly : r.pages === undefined || unread)) {
      r.stuck = failed;   // known not to turn into pages: it was not brought across, and is counted and named as before
      if (!r.stuck) {
        try {
          const units = await readPages(dealId, docId, name, src, had?.via, r);
          await meaning.ingest(dealId, docId, units);
        } catch {
          r.stuck = true;
          r.unpageable = true;
        }
      }
    } else if (!paged(name) && unread) {
      // a failed read leaves no words, whatever the record held: it is named, not counted as no text (#1023)
      await readSheetWords(src, dealId, docId, r);
    }
    return r;
  }
  /**
   * The files attached in the app that have no words yet, or that this PC's index does not hold (after the index's
   * version changed, #1147). They are in no folder the run reads, so each is read once here, where it is kept, and its
   * record said again if it changed. One whose text could not be read is named in `names` and counted in the result:
   * each run reads it again, and while any is unread no folder of the run keeps its listing (#427).
   */
  async function readAttached(
    dealId: string,
    names: string[],
    unreadAt: Set<string>,
    folders: DealFolder[],
    meaningReads: MeaningReads,
  ): Promise<number> {
    let unreadCount = 0;
    let namedCount = 0;                                   // every name added to `names`, for the timing
    for (const d of all(dealId).values()) {
      const places = [d, ...(d.copies ?? [])];
      const attached = places.filter((place) => place.folder === ATTACHED);
      const first = attached[0];
      if (!first) continue;
      const missingMeaning = await meaning.needs(dealId, d.docId);
      const unreadSource = { value: false };
      // #1823: Retry from any synced copy with the recorded bytes. A listed copy can still be locked.
      const source = missingMeaning
        ? findMatchingAttachment(attached, (place, failed) => matchingPlace(dealId, place, d.hash, failed), unreadSource)
        : { place: first, at: insideRoot(attachments, first.rel) };
      if (!source?.at || !fs.existsSync(source.at)) {
        if (unreadSource.value) noteMeaningRead(meaningReads, d.docId, false);
        if (attached.length === places.length) {
          names.push(first.name);
          namedCount++;
        }
        continue;
      }
      const { place, at } = source;
      const unindexed = !!o.index && !o.index.has(dealId, d.docId);
      if (d.words !== undefined && !unindexed && !missingMeaning) continue;
      const read = await readFile(dealId, d.docId, place.name, at, d, false);
      if (o.meaning) noteMeaningRead(meaningReads, d.docId, !read.textUnread && !read.stuck);
      if (read.textUnread) {
        names.push(place.name);
        unreadCount++;
        namedCount++;
      }
      if (wordsChanged(d.words, read.words) || read.pages !== d.pages
        || read.comments !== d.comments || read.notes !== d.notes) {
        const line = { docId: d.docId, hash: d.hash, name: place.name, folder: ATTACHED, rel: place.rel, size: d.size };
        say(dealId, { ...line, ...fileReadingFields(read) });
      }
      await read.embedSheet?.();
    }
    if (unreadCount) for (const f of folders) unreadAt.add(placeKey(f.path, ''));
    return namedCount;
  }

  // ---- indexing
  interface Job { folders: DealFolder[]; log: string[]; done: boolean; run: Promise<void>; timing?: IndexTiming; /** started by a look at folders already indexed, not by a person */ again?: boolean; /** with `again`: a check of everything starts by then and reads what this run finds, so a run that ends before it says so to onIndexed */ quietUntil?: number }
  /** The data room, a folder of it, or this PC's disk stopped answering: the run cannot go on, and must not be taken for one that finished. */
  class Broken extends Error {}
  const AWAY = 'The data room stopped answering.';
  const jobs = new Map<string, Job>();
  /**
   * Files that would not turn into pages since the app started, by path, with the size and date they had. Such a file has
   * no complete record, so without this every run (and the app starts runs by itself) would read it from the data room
   * again only to fail again. Kept in memory only: after a restart it is tried once more, in case what stopped it has passed.
   */
  const unpagedHere = new Map<string, { size: number; mtimeMs: number }>();
  /** starts that wait for the run under way: together they make one run, of every folder any of them asked for */
  const next = new Map<string, { folders: Map<string, DealFolder>; started: Promise<void> }>();
  function needsDocumentRead(name: string, had: DocRecord | undefined): boolean {
    return had?.words === undefined || (paged(name) && !DIRECT.test(name) && had.pages === undefined);
  }

  async function foldersForRun(dealId: string, folders: DealFolder[]) {
    const found: { folder: DealFolder; files: Listed[]; shut: string[] }[] = [];
    // A folder, or a folder inside it, that cannot be listed means the listing is not the whole of what is there: the run stops,
    // rather than index a part and take the rest for gone. One exception: a folder inside the deal's folder that this
    // person may not open (EACCES, EPERM) while the deal's folder itself lists. That is that folder's trouble, not the data
    // room's: the rest is indexed, the folder is named in the log, and nothing seen in it is taken as having left (see below).
    for (const folder of folders) {
      const top = localOf(dealId, folder.path);
      const failed: { dir: string; code: string }[] = [];
      const files = await walk(top, failed);
      const shut = shutIn(top, failed);
      if (shut.length < failed.length) throw new Broken(AWAY);
      // Folders closed to this person while the deal's folder still lists. If it no longer does (a sign-in to the share that
      // lapsed part-way gives the same errors), or nothing at all could be listed, it is the data room not answering.
      if (shut.length && !files.length) throw new Broken(AWAY);
      if (shut.length) {
        try {
          fs.readdirSync(top);
        } catch {
          throw new Broken(AWAY);
        }
      }
      found.push({ folder, files, shut: shut.map((x) => path.relative(top, x.dir).split(path.sep).join('/')) });
      folder.files = files.length;
      folder.size = size(files.reduce((total, file) => total + file.size, 0));
      folder.indexed = 0;
      folder.reviewed = 0;
      await tick();
    }
    return found;
  }

  async function cachedRoomBytes(dealId: string, file: Listed, name: string, hash: string) {
    const docId = docIdFor(hash);
    if (o.meaning && await meaning.needs(dealId, docId)) return;
    if (!needsDocumentRead(name, known(dealId, docId))) return { hash, local: null, size: file.size };
    const failed = unpagedHere.get(file.abs);
    if (failed?.size === file.size && failed.mtimeMs === file.mtimeMs) {
      return { hash, local: null, size: file.size, failed: true };
    }
  }

  interface RoomBytes {
    hash: string | null;
    local: string | null;
    size: number;
    broke?: string;
    failed?: boolean;
    read?: boolean;
    unreadableId?: string;
  }

  async function run(dealId: string, job: Job) {
    const found = await foldersForRun(dealId, job.folders);
    for (const f of job.folders) (stoppedAt[dealId] ??= {})[f.path] = { ...f };                       // from here on, a run that ends early is remembered: nothing indexed yet
    // how far it has got goes to disk after each file that had to be read, a few times a second while files are only
    // being recognized, and when the run ends or breaks
    saveStopped();
    let savedAt = Date.now();
    let unpaged = 0;
    let indexed = 0;
    const skipped = { unread: [] as string[], unpaged: [] as string[], wordless: [] as string[] };
    const foundAt = new Map<string, Set<string>>();                         // and which document is at each place it read
    const told = new Set<string>();                                         // the folders this run said anything new about
    // Each file that has to be read is brought across from the data room once: its fingerprint is worked out from the bytes as
    // they arrive, and its pages and words are read from the copy on this PC, which is then removed. A few are brought at a
    // time, because a share is slow at opening files more than at sending them. They are still worked on, and recorded, one
    // at a time and in order. A file already known by its size and date, with nothing missing from its record, is not read.
    const list = spreadsheetsLast(found.flatMap(({ folder, files }) => files.map((f) => ({ folder, f }))));
    const started = Date.now(); let reading = 0, readFrom = 0, readMs = 0, workMs = 0, bytes = 0, brought = 0;
    const meaningReads: MeaningReads = new Map();
    let listingChanged = false;
    const dir = inbox ? path.join(inbox, dealId) : null; if (dir) fs.rmSync(dir, { recursive: true, force: true });
    // `size` is the size of the bytes the fingerprint was worked out from, so that the two always describe the same file; `failed` says the file is known, from this session, not to turn into pages
    const bring = async (i: number): Promise<RoomBytes> => {
      const { f, folder } = list[i];
      const name = path.basename(f.abs);
      const had = hashes[f.abs];
      // its details could not be read: it is named, not read
      if (f.unreadable) return { hash: null, local: null, size: 0 };
      const hash = had && had.size === f.size && had.mtimeMs === f.mtimeMs ? had.hash : null;
      const cached = hash && await cachedRoomBytes(dealId, f, name, hash);
      if (cached) return cached;
      if (!dir) {                                                            // no working folder on this PC: the file is read where it is
        let st: fs.Stats; try { st = fs.statSync(f.abs); } catch { return { hash: null, local: null, size: f.size }; }
        const got = hashOf(f.abs, st); if (got) { brought++; bytes += st.size; }
        return { hash: got, local: null, size: st.size, read: true };
      }
      const local = path.join(dir, String(i), name);
      if (!reading++) readFrom = Date.now();
      let side: 'room' | 'pc' | null = null;                                  // which end failed first: the data room being read, or this PC being written to
      try {
        try { await fs.promises.mkdir(path.dirname(local), { recursive: true }); } catch (e) { side = 'pc'; throw e; }
        const h = createHash('sha256'); let n = 0;
        const from = fs.createReadStream(f.abs, { highWaterMark: 1 << 20 }); const to = fs.createWriteStream(local);
        from.once('error', () => { side ??= 'room'; }); to.once('error', () => { side ??= 'pc'; });
        await pipeline(from, new Transform({ transform(chunk, _enc, cb) { h.update(chunk); n += chunk.length; cb(null, chunk); } }), to);
        const got = h.digest('hex'); bytes += n; brought++;
        // remembered under the size and date of the listing only if that is what came across: a file replaced since the listing is read again next time
        if (n === f.size) learned(f.abs, f.size, f.mtimeMs, got);
        return { hash: got, local, size: n, read: true };
      } catch (e) {
        fs.rmSync(path.dirname(local), { recursive: true, force: true });
        const code = (e as { code?: string })?.code ?? '';
        if (side === 'pc') return { hash: null, local: null, size: f.size, broke: code === 'ENOSPC' ? 'This PC is out of disk space.' : 'The working folder on this PC could not be written to.' };
        // This one file cannot be read (it has gone since the listing, is locked, or may not be opened) and the folder is still there: it is left out and named.
        // Anything else is the data room not answering: the run stops there, and is not taken for a finished one.
        if (['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR'].includes(code) && isDir(localOf(dealId, folder.path))) {
          return { hash: null, local: null, size: f.size, unreadableId: hash ? docIdFor(hash) : undefined };
        }
        return { hash: null, local: null, size: f.size, broke: AWAY };
      }
      finally { if (!--reading) readMs += Date.now() - readFrom; }
    };
    const coming: ReturnType<typeof bring>[] = []; const unreadAt = new Set<string>();   // files that are there but could not be read in this run
    try {
      for (let i = 0; i < list.length; i++) {
        while (coming.length < list.length && coming.length < i + atOnce) coming.push(bring(coming.length));
        const { folder, f } = list[i];
        const { hash, local, broke, failed, read, size: bytesRead, unreadableId } = await coming[i];
        const name = path.basename(f.abs);
        const src = local ?? f.abs;
        if (broke) throw new Broken(broke);
        try {
          if (unreadableId) noteMeaningRead(meaningReads, unreadableId, false);
          if (!hash) noteUnread(skipped.unread, unreadAt, folder.path, f.rel);
          else {
            const docId = docIdFor(hash);
            const had = known(dealId, docId);
            foundAt.set(placeKey(folder.path, f.rel), new Set([docId]));
            // a file shown as pages is never indexed without them: it must convert, and the PDF must open
            // Nothing is uploaded. The file and its extracted words are counted on this PC.
            let asPages = true; const t0 = Date.now();
            const fileRead = await readFile(dealId, docId, name, src, had, !!failed);
            const { pages, words, stuck, unpageable, textUnread } = fileRead;
            if (unpageable) unpagedHere.set(f.abs, { size: f.size, mtimeMs: f.mtimeMs });
            if (stuck && pages === undefined) {   // pages it already had stay; only its words are missing
              asPages = false;
              // an empty file is named once, as empty (see `empty` below)
              if (f.size > 0) {
                unpaged++;
                skipped.unpaged.push(f.rel);
              }
            }
            // listed without words; its folder keeps no listing, so it is read again (#1056, #1023)
            // an empty file is named as empty and has nothing more to read until it changes, which shows in the listing
            if (textUnread && f.size > 0) noteUnread(skipped.unread, unreadAt, folder.path, f.rel);
            if (o.meaning) noteMeaningRead(meaningReads, docId, !textUnread && !stuck);
            if (meaningListingChanged(o.meaning, bytesRead, f.size)) {
              listingChanged = true;
              unreadAt.add(placeKey(folder.path, f.rel));
            }
            workMs += Date.now() - t0;
            if (asPages) {
              const line = { docId, hash, name, folder: folder.path, rel: f.rel, size: bytesRead };
              await keepIndexedPlace(dealId, line, { times: timesOf(f), src, had, read: fileRead }, { told, unreadAt });
              indexed++;
              if (words !== undefined && !words.length && f.size > 0) skipped.wordless.push(f.rel);
            }
          }
        } finally { if (local) fs.rmSync(path.dirname(local), { recursive: true, force: true }); }
        folder.indexed++; saveHashes(); (stoppedAt[dealId] ??= {})[folder.path] = { ...folder }; if (read || Date.now() - savedAt >= 250) { saveStopped(); savedAt = Date.now(); } await tick();
      }
    } finally {
      saveStopped();                                                         // however the run ends, where it got to is on disk
      await Promise.allSettled(coming);                                      // anything still on its way arrives before it is cleared
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      if (inbox) { try { fs.rmdirSync(inbox); } catch { /* another deal is being indexed, or it was never made */ } }
    }
    saveHashes(true);
    // what is no longer where it was seen in these folders has left that place; it may still be at another. A folder that reads as empty is taken as unreadable, not as emptied.
    for (const { folder, files, shut } of found) {
      if (!files.length) continue;
      // every place in the folder where any PC sees a document now, except where a file is there but could not be read today,
      // and anywhere in a folder this person may not open: what is in it is not known, so nothing in it has left
      const closed = (rel: string) => shut.some((s) => rel.startsWith(`${s}/`));
      const places: { docId: string; rel: string; by: Set<string>; missed?: string }[] = [];
      for (const [docId, sg] of both(dealId).sight) for (const p of sg.places.values()) if (p.folder === folder.path && p.by.size && !unreadAt.has(placeKey(folder.path, p.rel)) && !closed(p.rel)) places.push({ docId, rel: p.rel, by: new Set(p.by), ...(p.missed ? { missed: p.missed } : {}) });
      const still = (x: (typeof places)[number]) => !!foundAt.get(placeKey(folder.path, x.rel))?.has(x.docId);
      // Is this PC's copy the folder the other PCs saw, changed since in places, or only a part of it? Most of what is seen in it
      // (limits.sameFolder percent), here unchanged, says it is the folder. Then what is not here (deleted, or a new version saved over it) has left that place
      // for the PCs no longer reading it, so that a document the PC that read it last is no longer used to read again does not stay in the deal for
      // good. A PC that still sees it there says so when it next reads the folder, and it is back. A part of the folder, as
      // before, takes away only what this PC itself had seen.
      const whole = places.length > 0 && places.filter(still).length * 100 >= places.length * control.limits.sameFolder;
      // A subfolder that is not here at all, or holds no file here (selective sync, a subfolder not shared with this person, a
      // placeholder), is taken as not on this PC rather than emptied: what was seen in it goes only through the PCs that saw it.
      const dirOf = (rel: string) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
      const listed = new Set(files.map((f) => dirOf(f.rel)));
      // Only a PC that has not read the folder for timings.folderIdle (30 days) is spoken for: one no longer used. A PC still in
      // use says for itself what has left its copy, so two PCs whose copies differ for good, each way, never take each other's
      // documents away. A PC says it read the folder at most once a day when nothing is new (see below), so a clock a few
      // minutes out makes no difference.
      const now = Date.parse(clock()); const ago = (ms: number) => new Date(now - ms).toISOString();
      const readBy = both(dealId).reads.get(folder.path); const cutoff = ago(control.timings.folderIdle);
      const idle = (pc: string) => pc !== o.installId && (readBy?.get(pc) ?? '') < cutoff;
      const lists: Lists = new Map();
      for (const x of places) {
        if (still(x)) continue;
        // The listing did not have it. Before anything is said, the place is looked at again: a file the listing lost because
        // the folder stopped answering part-way (its details could not be read) has not left.
        if (!foundAt.has(placeKey(folder.path, x.rel)) && spot(dealId, { folder: folder.path, rel: x.rel }, all(dealId).get(x.docId)?.hash ?? '', lists) !== 'left') continue;
        const gone = [...x.by].filter(idle);
        if (whole && listed.has(dirOf(x.rel)) && gone.length) {
          // Another file at the place (a new version saved over it) proves this one left it, and it is cleared now. No file at
          // all may be one this PC's copy has yet to receive (a sync still running), so the document is cleared only if it is
          // still not there when a PC reads the folder again a day or more later; seen there meanwhile, it starts over.
          const replaced = foundAt.has(placeKey(folder.path, x.rel));
          if (replaced || (x.missed && x.missed < ago(DAY))) { told.add(folder.path); say(dealId, { docId: x.docId, cleared: { folder: folder.path, rel: x.rel, by: gone } }); }
          else if (!x.missed) { told.add(folder.path); say(dealId, { docId: x.docId, missed: { folder: folder.path, rel: x.rel } }); }
        }
        if (x.by.has(o.installId)) { told.add(folder.path); say(dealId, { docId: x.docId, left: { folder: folder.path, rel: x.rel } }); }
      }
      // this PC has read the folder, so is in use and not spoken for. Said on its first read, when the run said anything else
      // about the folder, and otherwise at most once a day: a run that finds nothing new adds no line the same day.
      // The folders inside it that it could not open are said with it, and it is said again when they change.
      // So are those another PC may not open that this one could, so that it speaks for them.
      const had = both(dealId).shuts.get(folder.path)?.get(o.installId); const opened = openedHere(dealId, folder.path, localOf(dealId, folder.path), shut);
      if (told.has(folder.path) || !sameList(had?.shut ?? [], shut) || !sameList(had?.opened ?? [], opened) || (readBy?.get(o.installId) ?? '') < ago(DAY)) say(dealId, { docId: '', read: folder.path, ...(shut.length ? { shut } : {}), ...(opened.length ? { opened } : {}) });
    }
    const attachedUnread = await readAttached(dealId, skipped.unread, unreadAt, job.folders, meaningReads);
    job.log = indexLog(found, skipped, indexed, unpaged);
    for (const f of job.folders) (stoppedAt[dealId] ??= {})[f.path] = { ...f, finished: true };       // kept, so that the deal can be told about every folder whichever run indexed it, also after a restart
    saveStopped();
    savePrints(dealId, found, unreadAt);
    await meaning.settle(dealId, found, meaningReads, () =>
      !listingChanged && !next.has(dealId) && jobs.get(dealId) === job);
    // how the time went, for this PC: on the result, and as one line in a file here that holds the latest run only (it is written over, so it never grows)
    job.timing = timingOf(list.length, brought, skipped.unread.length - attachedUnread, {
      bytes, started, readMs, workMs, atOnce,
    });
    noteTiming(dealId, job.timing);
    // A run started by a look that found nothing new and nothing gone (only a file's date changed, say) starts no first pass: it would cost model calls for nothing
    job.done = true; if (!job.again || told.size) o.onIndexed?.(dealId, job.quietUntil !== undefined && Date.now() < job.quietUntil ? { forCheck: true } : undefined);
  }

  /** No method throws: whatever goes wrong underneath comes back as a failure the app has a reaction to. */
  const safe = <A extends unknown[], T>(run: (...a: A) => Promise<Result<T>>) => async (...a: A): Promise<Result<T>> => {
    try { return await run(...a); } catch (error) { return folderFailure(error); }
  };

  /**
   * The tracked changes and comments in a document, passage by passage: as it was, as it reads now, and who changed what
   * and when. Worked out from the file when asked, and remembered while the app runs. A document that cannot have any
   * (a PDF, a spreadsheet) has an empty list.
   */
  const service_changes = safe(async (dealId: string, docId: string): Promise<Result<ChangeList>> => {
    const d = known(dealId, docId); if (!d) return fail({ kind: 'notFound', message: 'No such document in this deal' });
    const had = changeLists.get(docId); if (had) return ok(had);
    if (!paged(d.name) || PDF.test(d.name) || !o.convert?.changes) return ok({ passages: [], tracked: 0, complete: true });
    const at = await locate(dealId, d); if (!at) return fail({ kind: 'notFound', message: `${d.name} could not be found in the deal’s folders` });
    return listChanges(changeLists, docId, d.name, { list: o.convert.changes, file: at, serially: oneConversion });
  });

  /** Read presentation annotations when a prompt includes the document (#1781, #1784). */
  const deckAnnotations = <T>(read: (bytes: Uint8Array) => T) => safe(async (dealId: string, docId: string) => {
    const doc = known(dealId, docId);
    if (!doc) return fail({ kind: 'notFound', message: 'No such document in this deal' });
    const at = await locate(dealId, doc);
    if (!at) return fail({ kind: 'notFound', message: `${doc.name} could not be found in the deal’s folders` });
    return ok(read(fs.readFileSync(at)));
  });

  // A folder's listing as the New deal form last counted it, kept for a few minutes so the duplicate check on Create (sameRoom)
  // does not walk a data room of tens of thousands of files a second time. Only the newest few folders are kept.
  const listed = new Map<string, { at: number; files: Listed[] }>();
  const LISTED_MS = 5 * 60_000, LISTED_MAX = 8;
  const listing = async (p: string) => {
    const l = listed.get(p); if (l && Date.now() - l.at < LISTED_MS) return l.files;
    const files = await walk(p); listed.delete(p); listed.set(p, { at: Date.now(), files });
    if (listed.size > LISTED_MAX) listed.delete(listed.keys().next().value as string);
    return files;
  };

  /** a run under way for the deal, or one waiting to start */
  const busy = (dealId: string) => { const j = jobs.get(dealId); return (!!j && !j.done) || next.has(dealId); };
  /** looks at a deal's folders under way, so that a timer, a deal opened and a check asked for at once make one look */
  const looking = new Map<string, Promise<Result<'same' | 'running' | 'unknown'>>>();
  /** Confirm an unchanged listing once a day without asserting cleared document sightings again (#33). */
  function noteUnchangedRead(dealId: string, folder: string, shut: string[], opened: string[]) {
    const last = both(dealId).reads.get(folder)?.get(o.installId) ?? '';
    const yesterday = new Date(Date.parse(clock()) - DAY).toISOString();
    if (last > yesterday) return;
    try {
      say(dealId, {
        docId: '',
        read: folder,
        ...(shut.length ? { shut } : {}),
        ...(opened.length ? { opened } : {}),
      });
    } catch { /* A refused note can wait for the next look; other folders may need indexing now. */ }
  }
  /**
   * Whether this PC's word index has been started for the deal under the current version. Without it (an index file of
   * an older version, or none) an unchanged folder is read again, which writes it (#1023).
   */
  const indexBuilt = (dealId: string) => !o.index || o.index.built(dealId);
  const meaning = new DocumentMeaning({
    search: o.meaning,
    attachments,
    inventory: (dealId) => [...records(dealId).values()].filter(onDeal(dealId)),
    folders: o.folders,
    foldersNow: o.foldersNow,
    print: (dealId, folder) => printed[dealId]?.[folder],
    fingerprint: listingPrint,
    list: (dealId, folder, errors) => walk(localOf(dealId, folder), errors),
  });

  /**
   * Has anything changed in the folders this PC has indexed for a deal since a run last read them? Each folder is
   * listed (names, sizes and dates; nothing is opened) and the listing compared with the last run's. A folder that changed,
   * or whose last run did not finish, is indexed again, and the run decides what is new, changed or gone, as it always does.
   * A folder that cannot be listed whole, or reads as empty, is not reachable now: nothing is started or said for it.
   * 'unknown' for a deal this PC was never asked to index (indexing it is a person's to start); 'running' when a run is under way.
   */
  async function lookAgain(dealId: string, quietUntil?: number): Promise<Result<'same' | 'running' | 'unknown'>> {
    const kept = stoppedAt[dealId] ?? {};
    if (!o.meaning && !Object.keys(kept).length) return ok('unknown');
    if (busy(dealId)) return ok('running');
    const on = new Set(await o.folders(dealId));
    const check = await meaning.recheck(dealId, on, !!Object.keys(kept).length);
    const again: DealFolder[] = [];
    if (!check.known) return ok('unknown');
    for (const [p, f] of Object.entries(kept)) {
      if (!on.has(p)) continue;                                            // taken off the deal: never read again
      const at = localOf(dealId, p); if (!isDir(at)) continue;
      // a folder inside it that this person may not open is left out, as the run left it out, so the listing compares
      const failed: { dir: string; code: string }[] = []; const files = await walk(at, failed);
      const closed = shutIn(at, failed).map((x) => x.dir);
      if (failed.length > closed.length || !files.length) continue;
      // read again too when the folders another PC said it may not open that this PC can are not the ones it last said (one
      // to take in, or one its copy no longer holds), and
      // when the folders this PC may not open are not the ones it last said (it lost access to one, or one was renamed)
      const mine = closed.map((d) => path.relative(at, d).split(path.sep).join('/')); const had = both(dealId).shuts.get(p)?.get(o.installId);
      const opened = openedHere(dealId, p, at, mine); const vouched = had?.opened ?? [];
      const unchanged = printed[dealId]?.[p] === listingPrint(files)
        && sameList([...mine].sort(), [...(had?.shut ?? [])].sort()) && sameList(opened, [...vouched].sort());
      if (f.finished && indexBuilt(dealId) && unchanged && !check.missing.has(p)) {
        check.listed(p, files, closed);
        noteUnchangedRead(dealId, p, mine, opened);
        continue;
      }
      // something changed: it is read only once the folder has stopped changing, so a file still being copied in is left for the next look
      await new Promise((r) => setTimeout(r, o.settleMs ?? 2000));
      const fail2: { dir: string; code: string }[] = []; const twice = await walk(at, fail2); if (fail2.length > shutIn(at, fail2).length || listingPrint(twice) !== listingPrint(files)) continue;
      const { finished: _f, ...folder } = f; again.push(folder);
    }
    if (!again.length && !check.missing.has(ATTACHED)) {
      if (!busy(dealId)) await check.publish();
      return ok(busy(dealId) ? 'running' : 'same');
    }
    if (busy(dealId)) return ok('running');                                // a person started a run during the wait: it reads these folders too
    const r = await service.index(dealId, again); if (!r.ok) return r;
    const j = jobs.get(dealId); if (j && !j.done) { j.again = true; if (quietUntil !== undefined) j.quietUntil = quietUntil; }   // the run just started (nothing awaits between the check above and its start)
    return ok('running');
  }
  /**
   * The files attached on a deal that has since been deleted on another PC become its recovered copy's too, so what was
   * attached there still opens and sends from the copy (#117). The file stays where it was saved in the shared folder;
   * only its line is written again, under the copy. A document the copy already has is left as it is when its file
   * can be sent from here. What was written and what still cannot be sent are told (#744): a deal whose lines have not
   * synced here yet counts as one unresolved file, so the caller tries again.
   */
  async function carryAttached(fromDealId: string, toDealId: string): Promise<{ written: number; unresolved: number }> {
    const source = records(fromDealId);
    if (!source.size) return { written: 0, unresolved: 1 };
    const attached = [...source.values()].filter((d) => [d, ...(d.copies ?? [])].some((p) => p.folder === ATTACHED));
    const sendable = new Set(await sendableAmong(toDealId, attached.map((d) => d.docId)));
    const have = all(toDealId);
    let written = 0;
    for (const d of attached) {
      // a known document is left alone unless its file is not sendable and the copy lacks the attached place
      const known = have.get(d.docId);
      const placed = [known, ...(known?.copies ?? [])].some((p) => p?.folder === ATTACHED);
      if (sendable.has(d.docId) || (known?.name && placed)) continue;
      const place = [d, ...(d.copies ?? [])].find((p) => p.folder === ATTACHED)!;
      const line = { docId: d.docId, hash: d.hash, name: place.name, folder: ATTACHED, rel: place.rel, size: d.size };
      // what is known of the file goes with it, so the copy need not read it again
      say(toDealId, { ...line, ...fileReadingFields(d) });
      written++;
    }
    // nothing written: the first check still stands, so the files are not checked again
    const ids = attached.map((d) => d.docId);
    const unresolved = written ? (await unsendable(toDealId, ids)).length : ids.length - sendable.size;
    return { written, unresolved };
  }
  /** Of these documents of a deal, those whose file this PC can send now. */
  async function sendableAmong(dealId: string, docIds: string[]): Promise<string[]> {
    const left = new Set(await unsendable(dealId, docIds));
    return docIds.filter((id) => !left.has(id));
  }
  /** Of these documents of a deal, those whose file this PC cannot send now: gone, or not synced here yet (#671). */
  async function unsendable(dealId: string, docIds: string[]): Promise<string[]> {
    const found = new Set((await wanted(dealId, docIds)).map((w) => w.docId));
    return docIds.filter((id) => !found.has(id));
  }
  /** #1739: An attachment the service refuses never becomes a deal document. */
  async function prepareAttachment(
    dealId: string, doc: DocRecord, bytes: Uint8Array, requireReadable: boolean, reuse: WantedDoc[],
  ): Promise<Result<void>> {
    const { docId, name, rel } = doc;
    const at = path.join(attachments, rel);
    const { staged, remove } = await stageVerifiedBytes(path.dirname(at), at, bytes);
    const writes: Parameters<WordSink['add']>[] = [];
    const index: WordSink | undefined = o.index && { add: (...args) => { writes.push(args); } };
    try {
      const read: FileRead = { stuck: false, unpageable: false, textUnread: false };
      let units: readonly string[] | undefined;
      try {
        if (paged(name)) units = await readAttachmentPages(dealId, docId, name, staged, read, index);
        else if (requireReadable) await setSheetWords(staged, dealId, docId, read, index);
        else await readSheetWords(staged, dealId, docId, read, index);
      } catch (error) {
        const did = PDF.test(name) || !paged(name) ? 'opened' : 'converted to PDF';
        return failedAs('rejected', `${name} could not be ${did}, so it was not attached`, error);
      }
      if (reuse.length) return await loadAttachment(reuse, name);
      const properties = await fileProperties(name, () => bytes);
      const record = { ...doc, ...fileReadingFields({ ...read, properties }) };
      const loaded = await loadAttachment([wantedAt(dealId, record, staged)], name);
      if (!loaded.ok) return loaded;
      fs.renameSync(staged, at);
      try {
        say(dealId, record);
      } catch (error) {
        fs.rmSync(at, { force: true });
        throw error;
      }
      keepAttachmentWords(writes);
      await meaning.ingest(dealId, docId, units);
      await read.embedSheet?.(at);
      return ok(undefined);
    } finally {
      remove();
    }
  }

  /** The file is already saved. A failed local index write is retried on the next read. */
  function keepAttachmentWords(writes: Parameters<WordSink['add']>[]) {
    try {
      for (const write of writes) o.index?.add(...write);
    } catch {
      // The attachment remains usable by the model, even without a local word index.
    }
  }

  async function loadAttachment(docs: WantedDoc[], name: string): Promise<Result<void>> {
    try {
      await o.keeper.ensure(docs);
      return ok(undefined);
    } catch (error) {
      return fail({ kind: 'failed', message: (error as Error).message || `${name} could not be loaded` });
    }
  }

  const attach = safe(async (
    dealId: string, file: { name: string; bytes: Uint8Array }, options?: { requireReadable?: true },
  ) => {
    const { name, bytes } = file;
    const hash = hashBytes(bytes);
    const docId = docIdFor(hash);
    // A copy this PC can still find is reused. A missing copy is saved again (#34).
    const sent = await wanted(dealId, [docId]);
    // A prior copy may have been read in another format. Chat validates the incoming file before reusing it (#1739).
    const requireReadable = options?.requireReadable === true;
    const rel = `${dealId}/${o.installId}/${docId}${shortExt(name)}`;
    const attached = sent.length && !requireReadable ? await loadAttachment(sent, name) : await prepareAttachment(dealId, {
      docId, hash, name, folder: ATTACHED, rel, size: bytes.length,
    }, bytes, requireReadable, sent);
    return attached.ok ? ok({ doc: known(dealId, docId)?.name ?? name, docId }) : attached;
  });

  const service: DocumentService = {
    checkFolderPaths,
    scanFolder: safe(async (p) => {
      const checked = checkFolderPaths([p]);
      if (!checked.ok) return checked;
      if (!isDir(p)) return fail({ kind: 'notFound', message: `${p} could not be opened` });
      listed.delete(p);
      const files = await listing(p);
      return ok({ files: files.length, size: size(files.reduce((total, file) => total + file.size, 0)) });
    }),
    index: safe(async (dealId, folders) => {
      // That this PC was asked to index these folders is remembered before anything is checked: if the start is refused now
      // (the data room cannot be reached), the deal is still one this PC has to index, and it says so after a restart.
      // A folder asked for again is no longer finished, whatever an earlier run made of it; one left part-way keeps where it had got to.
      for (const f of folders) { const was = stoppedAt[dealId]?.[f.path]; if (!was || was.finished) (stoppedAt[dealId] ??= {})[f.path] = { ...f, indexed: 0, reviewed: 0 }; }
      saveStopped();
      for (const f of folders) if (!isDir(localOf(dealId, f.path))) return fail({ kind: 'notFound', message: `${f.path} could not be opened on this PC` });
      all(dealId);                                                          // if the shared folder cannot be read, say so now rather than part-way
      // One run per deal at a time. A start for folders the run under way already covers adds nothing. Any other start
      // waits for that run, and the starts that wait make one run between them, of every folder any of them asked for.
      const start = (list: DealFolder[]) => {
        const job: Job = { folders: list.map((f) => ({ ...f, indexed: 0, reviewed: 0 })), log: [`Indexing ${list.length} folder${list.length === 1 ? '' : 's'}`], done: false, run: Promise.resolve() };
        brokeWhy.delete(dealId);
        jobs.set(dealId, job);
        job.run = run(dealId, job).catch(async (error) => {
          if (!job.done) await meaning.end();
          if (jobs.get(dealId) === job) jobs.delete(dealId);
          if (error instanceof Broken) brokeWhy.set(dealId, error.message);
        });
      };
      const cur = jobs.get(dealId);
      if (!cur || cur.done) { start(folders); return ok(undefined); }
      if (folders.every((f) => cur.folders.some((c) => c.path === f.path))) return ok(undefined);
      let q = next.get(dealId);
      if (!q) { const mine = { folders: new Map<string, DealFolder>(), started: Promise.resolve() }; q = mine; next.set(dealId, mine); mine.started = cur.run.then(() => { next.delete(dealId); start([...mine.folders.values()]); }); }
      for (const f of folders) q.folders.set(f.path, f);
      await q.started; return ok(undefined);
    }),
    poll: safe(async (dealId): Promise<Result<{ folders: DealFolder[]; log: string[]; done: boolean; stopped?: boolean; why?: string; timing?: IndexTiming }>> => {
      // Every folder this PC has been asked to index for the deal, whichever run covered it: a run under way gives its own
      // live counts for its folders, and the rest are as they were left. The deal is done only when none is unfinished.
      const j = jobs.get(dealId); const kept = stoppedAt[dealId] ?? {}; const live = new Map((j && !j.done ? j.folders : []).map((f) => [f.path, f]));
      const folders = [...new Set([...Object.keys(kept), ...live.keys()])].map((p) => { const { finished: _f, ...f } = { ...kept[p], ...(live.get(p) ?? {}) } as DealFolder & { finished?: boolean }; return f; });
      if (j && !j.done) return ok({ folders, log: [...j.log], done: false });
      if (!folders.length) return ok({ folders: [], log: [], done: true });
      // a folder taken off the deal no longer holds it back: its part-way run is kept, for when it is put back
      let on: Set<string> | null = null; try { on = new Set(await o.folders(dealId)); } catch { /* not known: every folder counts */ }
      if (Object.entries(kept).some(([p, f]) => !f.finished && (!on || on.has(p)))) return ok({ folders, log: [], done: false, stopped: true, ...(brokeWhy.has(dealId) ? { why: brokeWhy.get(dealId) } : {}) });
      return ok({ folders, log: j ? [...j.log] : [], done: true, ...(j?.timing ? { timing: { ...j.timing } } : {}) });
    }),
    freshen: safe(async (dealId: string, opts?: { quietUntil?: number }) => {
      const quiet = typeof opts?.quietUntil === 'number' ? opts.quietUntil : undefined;
      const was = looking.get(dealId); if (was) return was;
      const p = lookAgain(dealId, quiet).finally(() => looking.delete(dealId)); looking.set(dealId, p); return p;
    }),
    readSheet: safe(async (dealId, ref, options) => {
      const record = records(dealId).get(ref.docId);
      const file = record ? await locate(dealId, record) : null;
      if (!record || !file) {
        return fail({ kind: 'notFound', message: `${ref.doc} could not be found in the deal’s folders` });
      }
      const bytes = await readIndexedBytes(file, record);
      if (!bytes.ok) return bytes;
      const data = await openSheet(bytes.value, record.name, options, o.convert);
      return data.ok ? selectSheetRectangle(data.value, options) : data;
    }),
    readDocumentFile: safe(async (dealId, ref, page = 1) => {
      const record = records(dealId).get(ref.docId);
      const file = record ? await locate(dealId, record, false) : null;
      if (!record || !file) {
        return fail({ kind: 'notFound', message: `${ref.doc} could not be found in the deal’s folders` });
      }
      if (!paged(record.name)) return fail({ kind: 'invalid', message: `${ref.doc} is a spreadsheet` });
      if (!Number.isInteger(page) || page < 1) {
        return fail({ kind: 'invalid', message: 'The PDF page must be a positive integer' });
      }
      const bytes = await readIndexedBytes(file, record);
      if (!bytes.ok) return bytes;
      const differs = record.via !== undefined && !!o.convert && o.convert.id !== record.via;
      const snapshot = PDF.test(record.name) || !inbox ? null : await stageVerifiedBytes(inbox, file, bytes.value);
      try {
        const shown = await pdfFor(ref.doc, differs, () => pdfOf(dealId, record, snapshot?.staged ?? file, true));
        return shown.ok ? documentFileView(shown.value, page) : shown;
      } finally {
        snapshot?.remove();
      }
    }),
    page: safe(async (dealId, ref: DocumentRef, loc): Promise<Result<PageView>> => {
      const d = records(dealId).get(ref.docId);
      const at = d ? await locate(dealId, d) : null;
      if (!d || !at) return fail({ kind: 'notFound', message: `${ref.doc} could not be found in the deal’s folders` });
      // a spreadsheet is read from the data room as it is now, values as the file shows them
      if (!paged(d.name)) return sheetView(ref.doc, loc, () => sheetsOf(at, true));
      const differs = d.via !== undefined && !!o.convert && o.convert.id !== d.via;
      const shown = await pdfFor(ref.doc, differs, () => pdfOf(dealId, d, at));
      if (!shown.ok) return shown;
      if (shown.value !== at) { // a converted copy stays only while it is among the last few opened
        const i = open.indexOf(d.docId); if (i >= 0) open.splice(i, 1); open.push(d.docId);
        while (open.length > control.limits.openPdfsKept) { const old = open.shift() as string; discard(old); }
      }
      return ok({ kind: 'pdf', url: pathToFileURL(shown.value).href, page: pageOf(loc) ?? 1,
        ...(d.pages !== undefined ? { pages: d.pages } : {}) });
    }),
    attach: (dealId, file, options) => meaning.attach(dealId, () => attach(dealId, file, options)),
    carryAttached: safe(async (fromDealId, toDealId) => ok(await carryAttached(fromDealId, toDealId))),
    unsendable: safe(async (dealId, docIds) => ok(await unsendable(dealId, docIds))),
    cached: safe(async () => ok(o.keeper.loaded())),
    list: safe(async (dealId) => ok(listOnDeal(dealId))),
    queueFamilyDescriptions: safe(async (dealId, docIds) => {
      const closed = closedFamilyDrafts(dealId, docIds);
      const open = docIds.filter((docId) => !closed.has(docId));
      if (open.length) o.describeSoon?.(dealId, open);
      return ok(undefined);
    }),
    families: safe(async (dealId) => {
      const { families, problems, byId } = familyRecords(dealId);
      const closed = closedFamilyDrafts(dealId, families.flatMap(({ drafts }) => drafts.map(({ docId }) => docId)));
      const view = { closed, room: roomOf(dealId), placeOf: keptPlaceOf(dealId) };
      return ok({ families: familyListing(families, byId, view), problems });
    }),
    drafts: safe(async (dealId, docId) => {
      const { families, byId } = familyRecords(dealId);
      const family = families.find((entry) => entry.drafts.some((draft) => draft.docId === docId));
      if (!family) return ok([]);
      const closed = closedFamilyDrafts(dealId, family.drafts.map(({ docId }) => docId));
      return ok(familyDraftRefs(family, byId, { closed, room: roomOf(dealId) }));
    }),
    /**
     * Is the data room in these folders one a deal already has? Each of `dealIds` whose every data-room document
     * matches one of the folders' files by name and size, with the smallest match identical by content (sameRoom.ts).
     * Documents only attached in the app are not counted. Only those
     * deals come back, best first. Nothing is recorded and no model is asked.
     */
    sameRoom: safe(async (paths: string[], dealIds: string[]): Promise<Result<RoomMatch[]>> => {
      // the folders' files as the New deal form listed them, each with its path from the folder's own name
      const withRoom = async (p: string) => (await listing(p)).map((f) => ({ ...f, room: roomPath({ folder: p, rel: f.rel }) }));
      const files = (await Promise.all(paths.filter(isDir).map(withRoom))).flat().filter((f) => !f.unreadable);
      if (!files.length) return ok([]);
      const out: RoomMatch[] = [];
      for (const dealId of dealIds) {
        const recs = [...records(dealId).values()].filter(onDeal(dealId));
        const match = sameRoomAs(dealId, files, recs, (f) => hashOf(f.abs, f));
        if (match) out.push(match);
      }
      saveHashes(true);
      return ok(out.sort((a, b) => b.matched - a.matched));
    }),
    places: safe(async (dealId, docId) => {
      const r = records(dealId).get(docId); if (!r) return ok([]);
      const room = roomOf(dealId);
      return ok([r, ...(r.copies ?? [])].map((p) => ({ folder: shownFolder(p, room), name: p.name })));
    }),
    findFolders: safe(async (dealIds) => {
      const known = rulesHere(rules, places);
      const home = o.home ?? os.homedir();
      const missing: MissingFolder[] = [];
      const empty: MissingFolder[] = [];
      let placed = 0;
      for (const dealId of dealIds) for (const folder of await o.folders(dealId)) {
        // a folder that reads as empty is looked for elsewhere as a missing one is, and else said apart: it is there, with nothing in it
        const local = localOf(dealId, folder); if (here(dealId, folder, local)) continue;
        const tries = [...candidates(folder, known, localFolderStyle), profileCandidate(folder, home)]
          .filter((candidate): candidate is string => !!candidate);
        const at = tries.find((c) => same(dealId, folder, c, false));
        if (at) { places = { ...places, [dealId]: { ...places[dealId], [folder]: at } }; placed++; } else (isDir(local) ? empty : missing).push({ dealId, folder });
      }
      if (placed) savePlaces();
      return ok({ placed, missing: missing.length, tops: topsOf([...missing, ...empty]), ...(empty.length ? { empty } : {}) });
    }),
    locateTop: safe(async (dealIds, top, picked) => {
      const checked = checkFolderPaths([picked]);
      if (!checked.ok) return checked;
      if (!isDir(picked)) return fail({ kind: 'notFound', message: `${picked} could not be opened` });
      const find = async (at: string) => {
        const taught = ruleFrom(top, at, localFolderStyle);
        const out: FolderPlace[] = [];
        for (const dealId of dealIds) for (const folder of await o.folders(dealId)) {
          if (here(dealId, folder, localOf(dealId, folder))) continue;
          const hit = locateChoices(folder, top, at, taught).find((candidate) => same(dealId, folder, candidate, true));
          if (hit) out.push({ dealId, folder, local: hit });
        }
        return out;
      };
      // nothing in the folder picked: it may be one above the top folder, so look there too before saying nothing is in it
      for (const at of [picked, ...deeper(top, picked, localFolderStyle).filter(isDir)]) {
        const out = await find(at);
        if (out.length) return ok(out);
      }
      return ok([]);
    }),
    placeFolders: safe(async (list) => {
      const checked = checkFolderPaths(list.map(({ local }) => local));
      if (!checked.ok) return checked;
      let saved = 0;
      for (const p of list) {
        if (!(await o.folders(p.dealId)).includes(p.folder) || !same(p.dealId, p.folder, p.local, true)) continue;   // gone from the deal, or no longer there, since it was found
        places = { ...places, [p.dealId]: { ...places[p.dealId], [p.folder]: p.local } }; saved++;
        const learned = ruleFrom(p.folder, p.local, localFolderStyle);
        if (learned) rules = [...rules.filter((rule) => key(rule.from) !== key(learned.from)), learned];
      }
      if (saved) { savePlaces(); o.local.write('folder-rules.json', JSON.stringify(rules)); }
      return ok(saved);
    }),
  };
  /**
   * Whether `candidate` on this PC is the deal's `folder`: it opens, and the documents checked by content are the same. Taken
   * without a person (`shown` false), every document recorded there must be there too at the same place and size (a stat
   * each, so an older copy missing a few is not taken); a folder a person points at may have changed since it was read, and
   * is read again here once used. A folder with nothing recorded yet has nothing to check against: it counts only where a person will look at it.
   */
  function same(dealId: string, folder: string, candidate: string, shown: boolean): boolean {
    if (!here(dealId, folder, candidate)) return false;                     // an empty folder is never a data room documents were read from, even one a person points at
    if (!shown) for (const d of records(dealId).values()) {
      if (d.folder !== folder) continue;
      const at = insideRoot(candidate, d.rel);
      try { if (at === null || fs.statSync(at).size !== d.size) return false; } catch { return false; }
    }
    const m = compare(dealId, folder, candidate);
    return m.checked > 0 ? m.matched === m.checked : shown;
  }
  /** #1739: A successful start can leave a job writing after its caller receives a reply. */
  async function drainIndexing() {
    for (;;) {
      const pending = [
        ...[...jobs.values()].filter((job) => !job.done).map((job) => job.run),
        ...[...next.values()].map((entry) => entry.started),
        ...looking.values(),
      ];
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  return Object.assign(service, {
    /** every document known in a deal */
    records: (dealId: string) => [...records(dealId).values()].filter(onDeal(dealId)),
    /** the name the deal's attached folder is shown by, as `list` gives it (#1678) */
    attachedRoom: roomOf,
    goneRecords,
    familyRecords,
    wanted,
    wantedPreview,
    /** the text of a cited page or cell, null when it cannot be read just now (`textAt`) */
    pageText: textAt,
    /** Keep what the model said a document is. Written once: a document that already has a summary keeps it. */
    describe(dealId: string, docId: string, review: Review) {
      const record = known(dealId, docId);
      if (record && record.summary === undefined) say(dealId, { docId, ...review });
    },
    /** Note that the model was asked what a document is and gave nothing usable: one more try, counted on every PC. Nothing for a document that has a summary. */
    undescribed: (dealId: string, docId: string) => { const d = known(dealId, docId); if (d && d.summary === undefined) say(dealId, { docId, tried: (d.undescribed?.tries ?? 0) + 1 }); },
    /**
     * Of these documents, which could not be sent, those that have not left the deal: at one of their places this PC
     * cannot tell (see `spot`), its folder or the file is locked or may not be opened, or it is back since. A check waits for them as it
     * waits for a dropped drive. Attachments are not looked at.
     */
    away: (dealId: string, docIds: string[]): string[] => {
      const docs = records(dealId); const lists: Lists = new Map();
      return docIds.filter((id) => {
        const d = docs.get(id); if (!d) return false;
        const now = [d, ...(d.copies ?? [])].filter((p) => p.folder !== ATTACHED).map((p) => spot(dealId, p, d.hash, lists));
        return now.some((x) => x !== 'left');                                // 'there' too: it came back since it could not be sent, and was not read
      });
    },
    shut,
    /**
     * The folders inside the deal's folders that a PC could not open when it last read the deal folder, that no PC in
     * use took in at its latest reading (`opened`), and in which no document of the deal has been found: what is in them has
     * never been read, so no check of the deal is complete. A PC not heard from about the folder for
     * timings.folderIdle neither speaks for it nor counts it as closed. A PC whose reading is older than the folder, or whose copy does not hold
     * it, did not take it in.
     * Each is a path from its deal folder, with the deal folder's name first when the deal has more than one.
     * Read from what the PCs said alone: nothing is listed.
     */
    unread: (dealId: string): string[] => {
      const now = o.foldersNow?.(dealId);
      const on = now ? new Set(now.map(windowsPath)) : null;
      const places = [...records(dealId).values()].flatMap((d) => [d, ...(d.copies ?? [])]); const out = new Set<string>();
      const { shuts, reads } = both(dealId);
      // a folder taken off the deal is left out
      const deals = [...shuts.keys()].filter((f) => !on || on.has(windowsPath(f)));
      const cutoff = new Date(Date.parse(clock()) - control.timings.folderIdle).toISOString();
      for (const folder of deals) {
        // only PCs in use count: one no longer used never looks again, so it could never take back a folder that was since renamed or removed
        const inUse = [...shuts.get(folder)!.entries()].filter(([pc]) => (reads.get(folder)?.get(pc) ?? '') >= cutoff).map(([, x]) => x);
        for (const rel of new Set(inUse.flatMap((x) => x.shut))) {
          if (inUse.some((x) => x.opened.includes(rel))) continue;               // a PC took it in, and recorded what is in it
          if (places.some((p) => p.folder === folder && p.rel.startsWith(`${rel}/`))) continue;
          out.add(deals.length > 1 ? `${path.basename(folder.replace(/[\\/]+$/, ''))}/${rel}` : rel);
        }
      }
      return [...out].sort();
    },
    drainIndexing,
    /** resolves when the deal's indexing job, if there is one, has finished */
    settled: (dealId: string) => jobs.get(dealId)?.run ?? Promise.resolve(),
    /** whether the deal's folders are being indexed now, or a run is waiting to start */
    indexing: (dealId: string) => { const j = jobs.get(dealId); return (!!j && !j.done) || next.has(dealId); },
    changes: service_changes,
    notes: deckAnnotations(officeNotes),
    deckComments: deckAnnotations(deckComments),
    /** the file a page URL's token stands for; null for a token this run did not give out */
    /** each of the deal's folders: where it is on this PC, and whether it can be opened there */
    folders: async (dealId: string) => (await o.folders(dealId)).map((folder) => ({ folder, local: localOf(dealId, folder), found: isDir(localOf(dealId, folder)) })),
    /** how a folder on this PC compares with each folder the deal has, best match first */
    matchFolder: async (dealId: string, candidate: string): Promise<FolderMatch[]> =>
      (await o.folders(dealId)).map((folder) => compare(dealId, folder, candidate)).sort((a, b) => b.matched / (b.checked || 1) - a.matched / (a.checked || 1)),
    /**
     * Say where one of the deal's folders is on this PC. It is saved when every document checked is there; refused when
     * none is; and when only some are, or there is nothing to check against yet, saved only if `accept` is given, which
     * means a person looked at the numbers and said yes.
     */
    mapFolder: async (dealId: string, folder: string, local: string, accept = false): Promise<Result<FolderMatch & { saved: boolean }>> => {
      if (!isDir(local)) return fail({ kind: 'notFound', message: `${local} could not be opened` });
      if (!(await o.folders(dealId)).includes(folder)) return fail({ kind: 'notFound', message: `The deal has no folder ${folder}` });
      const m = compare(dealId, folder, local);
      if (m.checked > 0 && m.matched === 0) return fail({ kind: 'rejected', message: `None of the ${m.checked} documents checked are in ${local}. It is not the same folder.` });
      const sure = m.checked > 0 && m.matched === m.checked;
      if (!sure && !accept) return ok({ ...m, saved: false });
      places = { ...places, [dealId]: { ...places[dealId], [folder]: local } }; if (local === folder) delete places[dealId][folder];
      o.local.write('folders.json', JSON.stringify(places)); return ok({ ...m, saved: true });
    },
  });
}

