import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';

let t = 0;

export const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };

let seq = 0;

export const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

export function make(kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, kv);
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, kv, repo };
}

export async function deal(store: Store, name = 'Datum') {
  await store.boot();
  await store.dispatch(CreateDeal, { name, folders: [] });
  const id = Object.values(store.get().deals).find((d) => d.name === `Project ${name}`)!.id;
  await store.loadDeal(id);
  return id;
}
