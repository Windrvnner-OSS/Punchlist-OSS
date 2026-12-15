import { familyFingerprint } from '../../src/backend/familyRound';
import { cleanFamilyDecision } from '../../src/backend/familySettlement';
/** Helpers shared by the documents backend tests: a temp folder, small real PDFs, a stand-in converter, a PC. */
import { expectOk } from '../expectOk';
import type { Result } from '../../src/domain/result';
import fs from 'node:fs';
import { zipOf } from './fixtures/zipOf';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { processTimeout } from '../deadlines';
import type { Sheet } from '../../src/domain/sheets';
import { nodeDocuments, docIdFor } from '../../src/backend/documents';
import { sha256 } from '../../src/domain/sha256';
import type { Converter } from '../../src/backend/convert';
import type { Folder } from '../../src/backend/logRepository';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { documentJournal } from '../../src/backend/documentJournal';
import { wordIndex } from '../../src/backend/wordIndex';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { SPREADSHEET } from '../../src/backend/ooxmlNames';

export const made: string[] = [];
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
}, processTimeout);
export const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-docs-'));
  made.push(dir);
  return dir;
};
export const put = (root: string, rel: string, data: string | Uint8Array) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};
export const bytesOf = (x: string | Uint8Array) => (typeof x === 'string' ? new TextEncoder().encode(x) : x);
export const idOf = (x: string | Uint8Array) => docIdFor(sha256(bytesOf(x)));
let ticks = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, ticks++)).toISOString();
/** the clock moves on this many days, as if no PC had run meanwhile */
export const later = (days: number) => {
  ticks += days * 24 * 60 * 60 * 1000;
};

/** a real, small PDF with this many pages */
export function pdf(text: string, pages = 1): Uint8Array {
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i++) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}, page ${i + 1}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  return pdfObjects(objs);
}

export function pdfObjects(objs: string[]): Uint8Array {
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  objs.forEach((obj, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = out.length;
  const entries = at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${entries}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
export const FA = pdf('credit agreement', 3);
export const SHA = pdf('shareholders agreement');
export const EYR = pdf('energy yield', 2);
/** a real Word file of three pages */
export const NOTES = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'Notes.docx')));
/** a financial model: what the converter gives for it (a cover and a debt sheet), and stand-in bytes for the file */
export const MODEL_SHEETS: Sheet[] = [
  { name: 'Cover', grid: [['Cover']] },
  { name: 'Debt', grid: Array.from({ length: 40 }, (_, r) => [`Line ${r + 1}`, String(r + 1), String((r + 1) * 1.5)]) },
];
export const MODEL = zipOf({
  'xl/workbook.xml': `<workbook xmlns="${SPREADSHEET.transitional}"><sheets/></workbook>`,
});

/** a data room with five documents and two housekeeping files that are not documents */
export function room() {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  put(vdr, '01 Legal/Credit Agreement.pdf', FA);
  put(vdr, '01 Legal/Shareholders Agreement.pdf', SHA);
  put(vdr, '02 Technical/Energy Yield Report.pdf', EYR);
  put(vdr, '03 Financial/Model v12.xlsx', MODEL);
  put(vdr, '03 Financial/Notes.docx', NOTES);
  put(vdr, '03 Financial/~$Notes.docx', 'lock');
  put(vdr, 'Thumbs.db', 'x');
  return { root, vdr };
}
/**
 * a converter for tests: quick, and refuses a file called Locked, or one that holds only "locked"
 * (an attached file is kept under its id, not its name)
 */
export function standInConverter(id = 'stand-in') {
  const calls: string[] = [];
  const convertFile = async (file: string, outDir: string, outName: string, info?: { tracked?: number }) => {
    calls.push(path.basename(file));
    if (/Locked/.test(file) || fs.readFileSync(file, 'utf8') === 'locked') throw new Error('password');
    if (info && /Redline/.test(file)) info.tracked = 4;
    const out = path.join(outDir, outName);
    fs.writeFileSync(out, pdf(`converted from ${path.basename(file).replace(/[()]/g, '')}`, 3));
    return out;
  };
  // the model's sheets, as LibreOffice would read them; any other spreadsheet can't be read
  const sheets = async (file: string) => {
    if (Buffer.from(fs.readFileSync(file)).equals(Buffer.from(MODEL))) return MODEL_SHEETS;
    throw new Error('not a spreadsheet');
  };
  const convert: Converter = Object.assign(convertFile, { id, sheets });
  return { calls, convert };
}
interface PcOptions {
  meaning?: import('../../src/backend/meaningSearch').MeaningSearch;
  limit?: number;
  folders?: string[];
  foldersNow?: () => string[] | null;
  convert?: Converter | null;
  shared?: Folder;
  atOnce?: number;
  index?: boolean;
  onIndexed?: () => void;
  stopping?: AbortSignal;
}
export function pc(root: string, name: string, svc = new StandInService(), o: PcOptions = {}) {
  const sharedPath = path.join(root, 'shared');
  const shared = o.shared ?? nodeFolder(sharedPath);
  const local = nodeFolder(path.join(root, `local-${name}`));
  const workPath = path.join(root, `work-${name}`);
  const keeper = new StoreKeeper(svc, local, { limit: o.limit ?? 500, clock, recheckMs: 0 });
  const done: string[] = [];
  const conv = standInConverter();
  // a short settle wait: the default 2 s is slept for real by every look that finds a change (#1441)
  const words = wordIndex(documentJournal({ shared, local, installId: name, clock }));
  const docs = nodeDocuments({
    settleMs: 50,
    shared, local, sharedPath, installId: name, keeper, clock, workPath,
    ...(o.convert === null ? {} : { convert: o.convert ?? conv.convert }),
    folders: async () => o.foldersNow?.() ?? o.folders ?? [path.join(root, 'vdr')],
    ...(o.foldersNow ? { foldersNow: o.foldersNow } : {}),
    onIndexed: (dealId) => {
      done.push(dealId);
      o.onIndexed?.();
    },
    ...(o.atOnce ? { atOnce: o.atOnce } : {}),
    ...(o.index ? { index: words } : {}),
    ...(o.meaning ? { meaning: o.meaning } : {}),
    ...(o.stopping ? { stopping: o.stopping } : {}),
  });
  const work = () => (fs.existsSync(workPath) ? fs.readdirSync(workPath) : []);
  return { docs, words, svc, keeper, done, shared, local, converted: conv.calls, work };
}
export const folder = (p: string) => ({ path: p, label: 'Data room', files: 0, size: '', indexed: 0, reviewed: 0 });
export const val = <T,>(r: Result<T>) => {
  expectOk(r);
  return r.value;
};
export async function indexAll(office: ReturnType<typeof pc>, vdr: string, deal = 'd1') {
  val(await office.docs.index(deal, [folder(vdr)]));
  await office.docs.settled(deal);
  return val(await office.docs.poll(deal));
}
/**
 * the log of the PC called office, holding only these lines in both copies (the PC's own copy once it exists):
 * the PC keeps a copy of its own log and puts back any line the shared copy lacks (#2071), so a test that sets
 * the log writes both
 */
export const keepLines = (root: string, lines: object[], dealId = 'd1') => {
  const text = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
  fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(root, 'shared', `docs-office-${dealId}.jsonl`), text);
  // the PC's own copy exists only once the PC has run in this room
  if (fs.existsSync(path.join(root, 'local-office'))) {
    fs.writeFileSync(path.join(root, 'local-office', `docs-office-${dealId}.jsonl`), text);
  }
};

/** a line this PC saved about a document under older rules, with the words they gave */
export const olderLine = (vdr: string, bytes: Uint8Array, rel: string, words: string[], pages?: number) => ({
  v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: idOf(bytes), hash: sha256(bytes),
  name: path.basename(rel), folder: vdr, rel, size: bytes.length, ...(pages !== undefined ? { pages } : {}), words,
});

/** Seed an already checked decision for tests of draft presentation. */
export function keepFamily(docs: ReturnType<typeof pc>['docs'], dealId: string, ids: string[]) {
  const component = docs.familyView(dealId).components.find(({ input }) =>
    input.length === ids.length && ids.every((id) => input.includes(id)));
  if (!component) throw new Error('Checked family fixture has no matching proposal component');
  docs.appendFamily(dealId, {
    kind: 'family', input: component.input, fingerprint: familyFingerprint(component, []),
    families: [cleanFamilyDecision(ids.map((id) => [id]))],
    comparisons: [], scores: [], checkedPairs: [], checkedMeaning: [], comparisonCandidates: [], gone: [],
  });
}
