import { createHash } from 'node:crypto';
import { suggestMapping } from '../../src/domain/importExport';
import { ok } from '../../src/domain/result';
import { readCsv, withSteps } from '../../src/domain/sheets';
import type { QaLogFiles } from '../../src/ports';

export const columns = ['No.', 'Question', 'Response'];
export const headers = columns.map((label, column) => ({ label, column }));
export const PATH = 'X:\\Deals\\Proseware\\Q&A\\Lender A Q&A.xlsx';
/** the log's rows as the import read them */
export const LOG = [['1', 'What is the DSCR?', ''], ['2', 'Who is the EPC contractor?', 'Fabrikam']];
export const importedLog = {
  sheet: 'Log', headerRow: 1, columns, mapping: suggestMapping(columns), make: true, rows: LOG,
};
/** A stand-in for the files, hashing the bytes of each fixture snapshot. */
export const fixtureStamp = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (grid: string[][]) => new TextEncoder().encode(JSON.stringify(grid));
export const originalStamp = fixtureStamp(encode([columns, ...LOG]));

export function files(over: Partial<QaLogFiles> = {}) {
  const saves: Parameters<QaLogFiles['save']>[0][] = [];
  const reads: Parameters<QaLogFiles['read']>[0][] = [];
  const made: Parameters<QaLogFiles['create']>[0][] = [];
  const key = ({ folder, file }: { folder: string; file: string }) => JSON.stringify([folder, file]);
  const written = new Map<string, string[][]>();
  const grid = (at: Parameters<QaLogFiles['stamp']>[0]) => written.get(key(at)) ?? [columns, ...LOG];
  const stamp = (at: Parameters<QaLogFiles['stamp']>[0]) => {
    const created = made.find((item) => key(item) === key(at));
    return fixtureStamp(created && !written.has(key(at)) ? created.bytes : encode(grid(at)));
  };
  const f: QaLogFiles = {
    stamp: async (at) => ok(stamp(at)),
    read: async (at) => {
      reads.push(at);
      const created = made.find((item) => key(item) === key(at));
      if (created && !written.has(key(at))) {
        const table = readCsv(created.bytes);
        return table.ok ? ok({ ...table.value, stamp: stamp(at) }) : table;
      }
      const [headings, ...rows] = grid(at);
      return ok({
        columns: headings,
        cols: headings.map((_, index) => index),
        lines: rows.map((_, index) => index + 2),
        lastRow: rows.length + 1,
        rows: rows.map((row) => [...row]),
        stamp: stamp(at),
      });
    },
    save: async (req) => {
      saves.push(req);
      const edited = withSteps([{ name: req.sheet, grid: grid(req) }], req.sheet, req.steps)!;
      written.set(key(req), edited[0].grid);
      return ok({
        status: 'written', stamp: stamp(req), archive: `Lender A Q&A 2026-11-15 100${saves.length}.xlsx`,
      });
    },
    create: async (req) => {
      made.push(req);
      return ok({ file: req.file });
    },
    ...over,
  };
  return { f, saves, reads, made };
}

export const firstWrittenLog = {
  status: 'written', path: PATH, archive: 'Lender A Q&A 2026-11-15 1001.xlsx',
  added: 0, answered: 1, updated: 0, changed: 0, clashed: [], unmerged: 0,
};

export const newCsvLog = {
  name: 'Project Proseware Q&A log', file: 'Project Proseware Q&A log.csv',
  folder: 'X:\\Deals\\Proseware\\Q&A v2', sheet: 'Sheet1', headerRow: 1,
};
