// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect } from 'vitest';
import { LogRepository } from '../../src/backend/logRepository';
import { Store } from '../../src/app/store';
import { fixedSession, mockAi, mockDocuments } from '../adapters/mocks';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { Mem, syncAll } from './pcs';
import { observeStoreWork } from '../fixtures/storeWork';

let nextId = 0;

export function pc(label: string, user: string) {
  const shared = new Mem();
  const local = new Mem();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 14, 9, 0, 0, 0) + (tick++) * 1000).toISOString();
  const repo = new LogRepository({
    shared, local, label, user: () => user, clock: now, newId: () => label.replace(/\W/g, '').toLowerCase(),
  });
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({ repo, ai: mockAi(opts), docs: mockDocuments(opts),
    fs: {}, sheets: csvCodec,
    session: fixedSession({
      user: { name: user, initials: 'XX' }, lastSeen: now(), models: [{ id: 'm', name: 'M' }], defaultModel: 'm',
    }),
    local: new MemoryLocal(),
    clock: { now },
    ids: { next: (prefix) => `${prefix}_01HPRBFXXXXXXXXXXXT${String(nextId++).padStart(7, '0')}` },
  });
  return { repo, shared, local, store, label, drain: observeStoreWork(store) };
}
export type PC = ReturnType<typeof pc>;
export const LIST = 'Issues list (Nov 14).pdf';
export const DOC = 'doc_issueslist14';

export const points = (title = 'Title', workstream = 'Legal') => Array.from({ length: 40 }, (_, index) => ({
  n: String(index + 1), text: `Point ${index + 1} as counsel wrote it.`, title: `${title} ${index + 1}`, workstream,
}));

export const findingsOf = (pc: PC, dealId: string) => Object.values(pc.store.get().findings)
  .filter((finding) => finding.dealId === dealId);

export async function twoPcs() {
  const a = pc('PC A', 'aroe');
  const b = pc('PC B', 'broe');
  const created = await a.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  expectOk(created);
  await syncAll(a, b);
  const [dealId] = Object.keys(a.store.get().deals);
  expect(b.store.get().deals[dealId]).toBeTruthy();
  return { a, b, dealId };
}
