// The stand-ins and fixtures shared by the document service's test files: a data room, a converter that needs no
// LibreOffice, and a document service on a temporary folder.
import { afterAll, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Sheet } from '../../src/domain/sheets';
import { nodeDocuments, docIdFor, hashBytes } from '../../src/backend/documents';
import type { Converter } from '../../src/backend/convert';
import type { Folder } from '../../src/backend/logRepository';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { wordIndex } from '../../src/backend/wordIndex';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { pdf } from './pdfKit';

const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
export const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-docs-'));
  made.push(d);
  return d;
};
export const put = (root: string, rel: string, data: string | Uint8Array) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
};
export const bytesOf = (x: string | Uint8Array) => (typeof x === 'string' ? new TextEncoder().encode(x) : x);
export const idOf = (x: string | Uint8Array) => docIdFor(hashBytes(bytesOf(x)));
let t = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, t++)).toISOString();
/** the clock moves on this many days, as if no PC had run meanwhile */
export const later = (days: number) => {
  t += days * 24 * 60 * 60 * 1000;
};

export const FA = pdf('credit agreement', 3);
export const SHA = pdf('shareholders agreement');
export const EYR = pdf('energy yield', 2);
/** a real Word file of three pages */
export const NOTES = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'Notes.docx')));
/** a financial model: what the converter gives for it (a cover and a debt sheet), and stand-in bytes for the file */
export const MODEL_SHEETS: Sheet[] = [
  { name: 'Cover', grid: [['Cover']] },
  {
    name: 'Debt',
    grid: Array.from({ length: 40 }, (_, r) => ['Line ' + (r + 1), String(r + 1), String((r + 1) * 1.5)]),
  },
];
export const MODEL = new TextEncoder().encode('PK\u0003\u0004 stands in for Model v12.xlsx');
/**
 * The model's most-used words: "line" in every row, then its numbers (#1147), "5" from every half figure such as "1.5";
 * numbers used equally often come in the order of the alphabet. "cover" and "debt", used twice, fall outside the 30.
 */
export const MODEL_WORDS = ['line', '5', '1', '10', '12', '13', '15', '16', '18', '19', '21', '22', '24', '25', '27',
  '28', '3', '30', '31', '33', '34', '36', '37', '39', '4', '40', '6', '7', '9', '11'];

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
 * A converter for tests: quick, and refuses a file called Locked, or one that holds only "locked" (an attached file is
 * kept under its id, not its name).
 */
export function standInConverter(id = 'stand-in') {
  const calls: string[] = [];
  const convert: Converter = Object.assign(
    async (file: string, outDir: string, outName: string, info?: { tracked?: number }) => {
      calls.push(path.basename(file));
      if (/Locked/.test(file) || fs.readFileSync(file, 'utf8') === 'locked') throw new Error('password');
      if (info && /Redline/.test(file)) info.tracked = 4;
      const out = path.join(outDir, outName);
      fs.writeFileSync(out, pdf(`converted from ${path.basename(file).replace(/[()]/g, '')}`, 3));
      return out;
    },
    {
      id,
      // the model's sheets, as LibreOffice would read them; any other spreadsheet can't be read
      sheets: async (file: string) => {
        if (Buffer.from(fs.readFileSync(file)).equals(Buffer.from(MODEL))) return MODEL_SHEETS;
        throw new Error('not a spreadsheet');
      },
    },
  );
  return { calls, convert };
}
interface PcOptions {
  limit?: number;
  folders?: string[];
  foldersNow?: () => string[] | null;
  convert?: Converter | null;
  shared?: Folder;
  atOnce?: number;
  index?: boolean;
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
  const docs = nodeDocuments({
    settleMs: 50,
    shared, local, sharedPath, installId: name, keeper, clock, workPath,
    ...(o.convert === null ? {} : { convert: o.convert ?? conv.convert }),
    folders: async () => o.folders ?? [path.join(root, 'vdr')],
    ...(o.foldersNow ? { foldersNow: o.foldersNow } : {}),
    onIndexed: (d) => done.push(d),
    ...(o.atOnce ? { atOnce: o.atOnce } : {}),
    ...(o.index ? { index: wordIndex(local) } : {}),
  });
  const work = () => (fs.existsSync(workPath) ? fs.readdirSync(workPath) : []);
  return { docs, svc, keeper, done, shared, local, converted: conv.calls, work };
}
export const folder = (p: string) => ({ path: p, label: 'Data room', files: 0, size: '', indexed: 0, reviewed: 0 });
export const val = <T,>(r: { ok: boolean; value?: T }) => {
  expect(r.ok).toBe(true);
  return r.value as T;
};
/** a line this PC saved about a document under older rules, with the words they gave */
export const olderLine = (vdr: string, bytes: Uint8Array, rel: string, words: string[], pages?: number) => ({
  v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: idOf(bytes), hash: hashBytes(bytes),
  name: path.basename(rel), folder: vdr, rel, size: bytes.length, ...(pages !== undefined ? { pages } : {}), words,
});
/** the shared log of the PC called office, holding only these lines */
export const keepLines = (root: string, lines: object[]) => {
  fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
  const text = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
  fs.writeFileSync(path.join(root, 'shared', 'docs-office-d1.jsonl'), text);
};
export const indexAll = async (x: ReturnType<typeof pc>, vdr: string, deal = 'd1') => {
  val(await x.docs.index(deal, [folder(vdr)]));
  await x.docs.settled(deal);
  return val(await x.docs.poll(deal));
};
