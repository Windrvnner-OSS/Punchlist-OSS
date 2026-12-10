import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { ok } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { memRepo, disk } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { MemoryLocal } from '../adapters/local';

let t = 0;
export const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };
let seq = 0;
export const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A found draft with two sources stands in for the model in these app tests.
export const foundDraft: AiService['draft'] = async (input) => ok({
  status: 'found',
  text: `The documents bear on this: ${input.questionText}`,
  sources: [
    { doc: 'Information memorandum.pdf', loc: 'p. 22', docId: 'doc_im' },
    { doc: 'Credit agreement (draft 1).pdf', loc: 'p. 142', docId: 'doc_fa' },
  ],
});
export function make(ai?: Partial<AiService>, kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo: memRepo(clock.now, kv),
    ai: { ...mockAi(opts), draft: foundDraft, ...ai },
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, kv };
}
export async function dealWithQuestion(store: Store, text = 'Please confirm the lock-up test.') {
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.dispatch(CreateQuestion, { dealId, text });
  const qid = Object.keys(store.get().questions)[0];
  return { dealId, qid };
}
export async function settle(store: Store, qid: string, status: string, tries = 50) {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (store.get().questions[qid]?.draft?.status === status) return;
    await sleep(10);
  }
}
