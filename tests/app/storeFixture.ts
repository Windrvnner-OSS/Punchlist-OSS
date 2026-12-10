import { csvCodec } from '../../src/adapters/spreadsheet';
import { Store } from '../../src/app/store';
import type { Repository } from '../../src/ports';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';

export function createStoreFixture() {
  let elapsedMs = 0;
  let seq = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, elapsedMs++)).toISOString() };
  const ids = {
    next: (prefix: string) => {
      const suffix = String(seq++).padStart(7, '0').replace(/[^0-9A-HJKMNP-TV-Z]/g, '0');
      return `${prefix}_01HZZZZZZZZZZZZZZZZ${suffix}`;
    },
  };

  function resetIds() {
    seq = 0;
  }

  function advanceClock(ms: number) {
    elapsedMs += ms;
  }

  function makeStore(kv = disk(), repo?: Repository, local = new MemoryLocal()) {
    const repository = repo ?? memRepo(clock.now, kv);
    const opts = { latency: [0, 0] as [number, number] };
    const store = new Store({
      repo: repository,
      ai: mockAi(opts),
      docs: mockDocuments(opts),
      fs: {},
      sheets: csvCodec,
      session: mockSession(opts),
      local,
      clock,
      ids,
    });
    return { store, kv, repo: repository };
  }

  return { makeStore, clock, resetIds, advanceClock };
}
