// A deal that owes its follow-up, with scripted lookup, first pass, checklist and room, for the tests of its payment.
import { editRecord, readRecord } from '../../src/app/autoRun';
import { CreateDeal } from '../../src/app/commands/deals';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { ok, type Result } from '../../src/domain/result';
import type { ChecklistRow, FirstPassSummary, KeyInformationResult } from '../../src/ports';
import { make } from './dealKit';
import { whenIndexed } from './indexingTestCompletion';

export const READ: KeyInformationResult = { sent: 3, parties: [], details: 'x' };
export const PASS: FirstPassSummary = { written: [], gaps: [], unsettled: [], marked: [] };
export const ONE_DOCUMENT = { docId: 'doc_1', name: 'a.pdf', folder: '' };
export const ROW = { id: 'i_1', text: 'A listed item' } as unknown as ChecklistRow;

export type Script = {
  lookup?: () => Promise<Result<KeyInformationResult>>;
  pass?: () => Promise<Result<FirstPassSummary>>;
  rows?: () => ChecklistRow[];
  list?: () => unknown[];
};

export async function owingDeal(script: Script = {}, owed: 'now' | 'quiet' = 'now') {
  const calls: string[] = [];
  const keyInformation = async () => { calls.push('lookup'); return (script.lookup ?? (async () => ok(READ)))(); };
  const firstPass = async () => { calls.push('pass'); return (script.pass ?? (async () => ok(PASS)))(); };
  const checklist = async () => ok((script.rows ?? (() => [ROW]))());
  const made = make({
    ai: { keyInformation, firstPass, checklist },
    docs: { list: async () => ok((script.list ?? (() => [ONE_DOCUMENT]))()) as never },
  });
  await made.store.boot();
  const folders = [{ path: 'C:\\Deals\\P', label: 'R', files: 3, size: '1 MB' }];
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await IndexDeal.run(made.store, { dealId });
  await whenIndexed(made.store, dealId);
  editRecord(made.store, dealId, (record) => ({ ...record, owed, attempts: 0 }));
  return { ...made, dealId, calls, record: () => readRecord(made.store, dealId) };
}

