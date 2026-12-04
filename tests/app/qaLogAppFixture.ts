import { expect } from 'vitest';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse, EditQuestionField } from '../../src/app/commands/questions';
import { dealQuestions, qaKept, qaVersions } from '../../src/app/state';
import { keepImportedLog } from '../../src/app/qaLog';
import { suggestMapping } from '../../src/domain/importExport';
import { ok } from '../../src/domain/result';
import type { QaLogFiles } from '../../src/ports';
import { columns, files, LOG, PATH } from './qaLogFixture';
import { exportQaLog } from './qaLogWriteFixture';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 15, 10, 0, 0, tick++)).toISOString() };
let sequence = 0;
const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(sequence++).padStart(7, '0')}` };

export async function makeQaLogApp(
  qaLogs: QaLogFiles, picks = ['X:\\Deals\\Proseware\\Q&A v2'], path: string | null = PATH, rows = LOG,
) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const asked: number[] = [];
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {
      pickFolders: async () => { asked.push(1); return ok(picks); },
      pathFor: null,
      save: async () => ok('saved' as const),
    },
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    qaLogs,
    clock,
    ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId);
  await store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR?' });
  await store.dispatch(CreateQuestion, { dealId, text: 'Who is the EPC contractor?' });
  const [q1, q2] = dealQuestions(store.get(), dealId);
  for (const q of [q1, q2]) {
    await store.dispatch(EditQuestionField, { dealId, questionId: q.id, field: 'askedBy', value: 'Lender A' });
  }
  await store.dispatch(SetResponse, { dealId, questionId: q2.id, response: 'Fabrikam' });
  expect((await keepImportedLog(store, dealId, {
    path, sheet: 'Log', headerRow: 1, columns,
    mapping: suggestMapping(columns), make: true, rows,
  })).ok).toBe(true);
  return { store, dealId, asked };
}

export async function twoVersions(response = 'Contoso') {
  const at = (reply: string) => ({
    columns, cols: [0, 1, 2], lines: [2, 3], lastRow: 3,
    rows: [['1', 'What is the DSCR?', ''], ['2', 'Who is the EPC contractor?', reply]], stamp: reply,
  });
  const box = { file: at('Fabrikam') };
  const { f, saves } = files({ read: async () => ok(box.file) });
  const { store, dealId } = await makeQaLogApp(f);
  const q2 = dealQuestions(store.get(), dealId)[1];
  box.file = at(response);
  await store.dispatch(SetResponse, { dealId, questionId: q2.id, response: 'Fabrikam Construction' });
  expect(await exportQaLog(store, dealId)).toMatchObject({ value: { status: 'written', kept: [2] } });
  const q = () => store.get().questions[q2.id];
  expect([qaVersions(store.get(), q()), qaKept(store.get(), q())]).toEqual(['Two versions', { response }]);
  return { store, dealId, q, saves, box, at };
}
