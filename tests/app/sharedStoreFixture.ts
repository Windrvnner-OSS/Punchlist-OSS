import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import type { DocumentService, Repository } from '../../src/ports';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo, type MemRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../adapters/mocks';

let tick = 0;
let sequence = 0;
export const clock = { now: () => new Date(Date.UTC(2026, 10, 10, 16, 0, 0, tick++)).toISOString() };
export const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXV${String(sequence++).padStart(7, '0')}` };

export function make(kv = disk(), docs?: DocumentService, wrap?: (repo: MemRepo) => Repository) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now, { ...kv, label: 'PC A' });
  const store = new Store({
    repo: wrap ? wrap(repo) : repo,
    ai: mockAi(opts, repo),
    docs: docs ?? mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, repo, kv };
}

type SharedFolder = { path: string; label: string; files: number; size: string };
export async function deal(made: ReturnType<typeof make>, name: string, folders: SharedFolder[] = []) {
  if (made.store.get().boot.stage !== 'ready') await made.store.boot();
  const created = resultValue(await made.store.dispatch(CreateDeal, { name, folders })).created;
  if (!created) throw new Error('CreateDeal returned no deal ID');
  await made.store.loadDeal(created.id);
  return created.id;
}
