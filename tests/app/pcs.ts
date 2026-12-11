import { chained } from '../../src/domain/errors';
/** Two (or three) PCs on stand-in folders, each with its own Store and clock, and a sync client that carries files across by hand. */
import { LogRepository } from '../../src/backend/logRepository';
import { Store } from '../../src/app/store';
import { fixedSession, mockAi, mockDocuments } from '../adapters/mocks';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions, dealFindings } from '../../src/app/state';
import { observeStoreWork } from '../fixtures/storeWork';
import type { ImportRow } from '../../src/domain/importExport';

import { MemoryJournal } from '../adapters/memoryJournal';
import { StampedFiles } from '../adapters/memRepo';
import type { Folder } from '../../src/backend/logRepository';

/** Match the text-only folder used by the deal-scale I/O budgets. */
export class Mem extends MemoryJournal implements Folder {
  readonly files: Map<string, string> = new Map<string, string>();

  list() {
    return [...this.files.keys()];
  }

  size(name: string) {
    const text = this.files.get(name);
    return text === undefined ? -1 : Buffer.byteLength(text);
  }

  read(name: string) {
    return this.files.get(name) ?? null;
  }

  append(name: string, text: string) {
    this.files.set(name, (this.files.get(name) ?? '') + text);
  }

  write(name: string, text: string) {
    this.files.set(name, text);
  }
}

/** A folder that reports file times, so a repository can trust its "compared" hint (#2130); the I/O budgets use Mem. */
export class TimedMem extends Mem {
  readonly files = new StampedFiles();

  modifiedAt(name: string) {
    return this.files.modifiedAt(name);
  }
}

/** the sync client: every PC's copy of the shared folder ends up with every file at its longest */
export function carry(...fs: Mem[]) { for (const a of fs) for (const b of fs) if (a !== b) for (const [n, t] of a.files) { const have = b.files.get(n) ?? ''; if (t.length > have.length) b.files.set(n, t); } }
let idn = 0;
/** One PC: its own copy of the shared folder, its own local folder, its own clock (`skewMs` ahead of or behind the others). */
export function pc(label: string, user: string, skewMs = 0, folder: new () => Mem = Mem) {
  const shared = new folder(), local = new folder(); let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 12, 9, 0, 0, 0) + skewMs + (tick++) * 10).toISOString();
  const repo = new LogRepository({ shared, local, label, user: () => user, clock: now, newId: () => label.replace(/\W/g, '').toLowerCase() });
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({ repo, ai: mockAi(opts), docs: mockDocuments(opts),
    fs: {}, sheets: csvCodec,
    session: fixedSession({
      user: { name: user, initials: 'XX' }, lastSeen: now(), models: [{ id: 'm', name: 'M' }], defaultModel: 'm',
    }),
    local: new MemoryLocal(),
    clock: { now }, ids: { next: (p: string) => `${p}_01HPRBFXXXXXXXXXXXT${String(idn++).padStart(7, '0')}` } } as any);
  return { repo, shared, local, store, label, drain: observeStoreWork(store) };
}
export type PC = ReturnType<typeof pc>;
/** Sync the PCs without waiting for Store work that a test is holding back on purpose. */
export async function syncHeld(...pcs: PC[]) {
  carry(...pcs.map(({ shared }) => shared));
  for (const pc of pcs) await pc.store.refreshSync();
}

export async function syncAll(...pcs: PC[]) {
  await syncHeld(...pcs);
  await Promise.all(pcs.map((pc) => pc.drain()));
}
/** a deal with one question and one finding on A, opened on B (and C) as well */
export async function twoPcs(skewB = 0) {
  const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe', skewB);
  await A.store.boot(); await A.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }); const dealId = Object.keys(A.store.get().deals)[0]; await A.store.loadDeal(dealId, { gaps: false });
  await A.store.dispatch(CreateQuestion, { dealId, text: 'Is there a decommissioning bond?' }); const qid = dealQuestions(A.store.get(), dealId)[0].id;
  await A.store.dispatch(CreateFinding, { dealId, title: 'Lock-up ratio below covenant', body: ['DSCR 1.05x against 1.10x.'], workstream: 'Financial' }); const fid = dealFindings(A.store.get(), dealId)[0].id;
  carry(A.shared, B.shared); await B.store.boot(); await B.store.loadDeal(dealId, { gaps: false }); await B.drain();
  return { A, B, dealId, qid, fid };
}
/** one row of a Q&A import */
export const row = (n: number, text: string, response = ''): ImportRow => ({ n, text, askedBy: '', received: '', workstream: '', priority: '', response, respondedBy: '', responded: '', status: '' }) as ImportRow;
export const okd = (r: { ok: boolean; error?: { message: string } }) => {
  if (!r.ok) throw chained(r.error?.message ?? 'refused', r.error);
  return r as any;
};



/** Import on A, then open the synced deal on B. */
export async function importedOnPeers(name: string, rows: ImportRow[]) {
  const A = pc('PC A', 'adoe');
  const B = pc('PC B', 'sroe', -4000);
  await A.store.boot();
  okd(await A.store.dispatch(CreateDeal, { name, folders: [] }));
  const [dealId] = Object.keys(A.store.get().deals);
  await A.store.loadDeal(dealId, { gaps: false });
  okd(await A.store.dispatch(ImportQuestions, { dealId, rows }));
  await A.drain();

  carry(A.shared, B.shared);
  await B.store.boot();
  await B.store.loadDeal(dealId, { gaps: false });
  await B.drain();
  return { A, B, dealId };
}
