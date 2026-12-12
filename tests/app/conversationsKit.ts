import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { memRepo, disk, type Disk, type MemRepo } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import type { AiService, AiSignIn, DocumentService, LocalStore, ConversationStore } from '../../src/ports';

let t = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };
let seq = 0;
const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

export function make(over: {
  ai?: Partial<AiService>;
  docs?: Partial<DocumentService>;
  kv?: Disk;
  local?: LocalStore;
  repo?: MemRepo;
  stopping?: AbortSignal;
  signin?: AiSignIn;
  conversations?: ConversationStore;
} = {}) {
  const opts = { latency: [0, 0] as [number, number] };
  const kv = over.kv ?? disk();
  const local = over.local ?? new MemoryLocal();
  // A second window of the same PC shares its store.
  const repo = over.repo ?? memRepo(clock.now, kv);
  const store = new Store({
    repo,
    conversations: over.conversations,
    ai: { ...mockAi(opts, repo), ...over.ai },
    docs: { ...mockDocuments(opts), ...over.docs },
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    signin: over.signin,
    local,
    clock,
    ids,
  }, undefined, { stopping: over.stopping });
  return { store, kv, repo, local };
}

export async function deal(store: Store, name = 'Datum') {
  await store.boot();
  await store.dispatch(CreateDeal, { name, folders: [] });
  const id = Object.values(store.get().deals).find((deal) => deal.name === `Project ${name}`)!.id;
  await store.loadDeal(id);
  return id;
}
