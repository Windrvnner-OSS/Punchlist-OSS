import { Store } from '../../src/app/store';
import { keepImportedLog } from '../../src/app/qaLog';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, EditQuestionField, SetResponse } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { resultValue } from '../../src/domain/result';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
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

export function files(over: Partial<QaLogFiles> = {}, initial = [columns, ...LOG]) {
  const saves: Parameters<QaLogFiles['save']>[0][] = [];
  const reads: Parameters<QaLogFiles['read']>[0][] = [];
  const made: Parameters<QaLogFiles['create']>[0][] = [];
  const key = ({ folder, file }: { folder: string; file: string }) => JSON.stringify([folder, file]);
  const written = new Map<string, string[][]>();
  const grid = (at: Parameters<QaLogFiles['stamp']>[0]) => written.get(key(at)) ?? initial;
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
      return ok({ file: req.file, stamp: fixtureStamp(req.bytes) });
    },
    ...over,
  };
  return { f, saves, reads, made };
}

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 15, 10, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

export async function makeLogStore(qaLogs: QaLogFiles, path: string | null = PATH, rows = LOG) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    qaLogs,
    clock,
    ids,
  });
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }));
  const [dealId] = Object.keys(store.get().deals);
  await store.loadDeal(dealId);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR?' }));
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Who is the EPC contractor?' }));
  const [first, second] = dealQuestions(store.get(), dealId);
  for (const question of [first, second]) {
    resultValue(await store.dispatch(EditQuestionField, {
      dealId, questionId: question.id, field: 'askedBy', value: 'Lender A',
    }));
  }
  resultValue(await store.dispatch(SetResponse, { dealId, questionId: second.id, response: 'Fabrikam' }));
  resultValue(await keepImportedLog(store, dealId, {
    path, sheet: 'Log', headerRow: 1, columns,
    mapping: suggestMapping(columns), make: true, rows,
  }));
  return { store, dealId };
}
