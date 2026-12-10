// Two PCs on two LogRepository installs with the change files carried across by hand, for the deleted-elsewhere tests.
import { expect, vi } from 'vitest';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import { conversationLog } from '../../src/backend/conversationLog';
import { Store } from '../../src/app/store';
import { fixedSession, mockAi, mockDocuments } from '../adapters/mocks';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { AddDealItems } from '../../src/app/commands/checklist';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateFinding } from '../../src/app/commands/findings';

import type { Source } from '../../src/domain/model';

// Track the recovery consumer itself, not indexing which starts only after the copy has landed.
const recoveries = vi.hoisted(() => new WeakMap<Store, Set<Promise<void>>>());
vi.mock('../../src/app/recovered', async (original) => {
  const actual = await original<typeof import('../../src/app/recovered')>();
  return { ...actual, keepUnseen(store: Store, unseen: Parameters<typeof actual.keepUnseen>[1]) {
    const work = actual.keepUnseen(store, unseen);
    const pending = recoveries.get(store);
    pending?.add(work);
    const done = () => { pending?.delete(work); };
    void work.then(done, done);
    return work;
  } };
});

export class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(n: string) { const t = this.files.get(n); return t == null ? -1 : Buffer.byteLength(t); }
  read(n: string) { return this.files.get(n) ?? null; }
  append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); }
  write(n: string, t: string) { this.files.set(n, t); }
}

/** OneDrive between the PCs given: each file goes to the others, the longer copy winning (files only grow) */
export function carry(...folders: Mem[]) {
  for (const from of folders) {
    for (const to of folders) {
      if (from === to) continue;
      for (const [name, text] of from.files) {
        const have = to.files.get(name) ?? '';
        if (text.length > have.length) to.files.set(name, text);
      }
    }
  }
}

let idn = 0;
type Disk = { shared: Mem; local: Mem; id: string; win?: MemoryLocal };

/** The services of one PC: its two folders, its window storage and the answers it is given. */
function services(label: string, user: string, startMin: number, disk?: Disk) {
  const shared = disk?.shared ?? new Mem();
  const local = disk?.local ?? new Mem();
  const win = disk?.win ?? new MemoryLocal();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 17, 9, startMin, 0, 0) + (tick++) * 1000).toISOString();
  const id = disk?.id ?? label.replace(/\W/g, '').toLowerCase();
  const repo = new LogRepository({ shared, local, label, user: () => user, clock: now, newId: () => id });
  return { shared, local, win, now, id, repo };
}

export function pc(label: string, user: string, startMin = 0, disk?: Disk) {
  const { shared, local, win, now, id, repo } = services(label, user, startMin, disk);
  const opts = { latency: [0, 0] as [number, number] };
  const models = [{ id: 'm', name: 'M' }];
  const info = { user: { name: user, initials: 'XX' }, lastSeen: now(), models, defaultModel: 'm' };
  const store = new Store({
    repo, ai: mockAi(opts), docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: fixedSession(info),
    local: win,
    conversations: conversationLog({ shared, local, installId: id, user: () => user, clock: now }),
    clock: { now },
    ids: { next: (prefix: string) => `${prefix}_01HPRBFXXXXXXXXXXXT${String(idn++).padStart(7, '0')}` },
  } as any);
  const pending = new Set<Promise<void>>();
  recoveries.set(store, pending);
  const drain = async () => {
    while (pending.size) await Promise.all([...pending]);
  };
  return { repo, shared, local, win, store, label, id, user, drain };
}
export type PC = ReturnType<typeof pc>;

export const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

export async function syncAll(...pcs: PC[]) {
  carry(...pcs.map((one) => one.shared));
  for (const one of pcs) await one.store.refreshSync();
  await Promise.all(pcs.map((one) => one.drain()));
}

/** wait until `ok` holds (the copy is made in the background, after the sync state is read) */
export async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(ok(), what).toBe(true);
}

export const run = async (one: PC, cmd: any, input: any) => {
  const result = await one.store.dispatch(cmd, input, { quiet: true });
  expect(result.ok, JSON.stringify(!result.ok && result.error)).toBe(true);
  await one.store.settled((result as any).value.opId);
  return result as any;
};

export const PARTIES = ['Lender A', 'Lender B', 'Bidder 1', 'Bidder 2'];
export const TOPICS = [
  'revenue by customer', 'EBITDA adjustments', 'change of control clauses', 'pending litigation', 'pension deficit',
  'capex plan', 'working capital peg', 'key employee retention',
];
export const rows = (count: number) => Array.from({ length: count }, (_, i) => ({
  n: i + 1,
  text: `Please provide ${TOPICS[i % TOPICS.length]} for entity ${Math.floor(i / TOPICS.length) + 1}, item ${i + 1}.`,
  askedBy: PARTIES[i % PARTIES.length],
  received: '2026-11-02',
  workstream: i % 2 ? 'Legal' : 'Financial',
  priority: '' as const,
  response: i % 5 === 0 ? `See data room folder 3.${i}` : '',
  respondedBy: i % 5 === 0 ? 'Target' : '',
  responded: '',
  status: '' as const,
}));
export const EPC: Source = { doc: 'EPC contract.pdf', loc: 'p. 80', docId: 'doc_epc' };
export const ITEMS = [
  'Interconnection agreement signed', 'Land lease term covers the asset life',
  'EPC liability cap at least 20% of contract price', 'O&M contract in place',
  'Insurance program reviewed by advisor',
];

/** Two PCs with one deal of `questions` imported questions, `findings` findings and the checklist items, synced. */
/** B is the PC that goes offline. */
export async function world(o: { questions?: number; findings?: number } = {}) {
  const A = pc('PC A', 'adoe');
  const B = pc('PC B', 'bdoe', 7);
  await A.store.boot();
  await B.store.boot();
  const folder = { path: 'X:\\Deals\\Proseware\\VDR', label: 'Data room', files: 412, size: '1.2 GB' };
  const r = await run(A, CreateDeal, { name: 'Proseware', folders: [folder] });
  const dealId = A.store.get().ops[r.value.opId].targets[0] ?? Object.values(A.store.get().deals)[0].id;
  await A.store.loadDeal(dealId, { gaps: false });
  await run(A, AddDealItems, { dealId, items: ITEMS.map((text) => ({ text, from: [{ layer: 'broad', value: '' }] })) });
  if (o.questions) await run(A, ImportQuestions, { dealId, rows: rows(o.questions) });
  for (let i = 0; i < (o.findings ?? 0); i++) {
    const topic = TOPICS[i % TOPICS.length];
    const body = [`The ${topic} needs a closer look. [1]`];
    const title = `${topic} ${i + 1}`;
    await run(A, CreateFinding, { dealId, title, workstream: 'Legal', body, sources: [EPC], origin: 'chat' });
  }
  await syncAll(A, B);
  await A.store.loadDeal(dealId, { gaps: false });
  await B.store.loadDeal(dealId, { gaps: false });
  return { A, B, dealId };
}
export const copyOf = (one: PC) => Object.values(one.store.get().deals).find((d) => d.name.endsWith('(recovered)'));
