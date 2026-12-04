import { expect, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import type { Scope } from '../../src/app/conversations';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { ok } from '../../src/domain/result';
import type { ConversationStore, DocumentService } from '../../src/ports';
import { disk, memRepo } from '../adapters/memRepo';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

export const at = new Date(2026, 10, 25, 0, 10).toISOString();
export const clock = { now: () => at };
export const id = (kind: string, n: number) => `${kind}_${String(n).padStart(26, '0')}`;
let seq = 0;
const ids = { next: (kind: string) => id(kind, ++seq) };
export const instructions = portfolioQuestions();
export const sources = [{ doc: 'Executed power purchase agreement.pdf', docId: 'doc_ppa', loc: 'p. 18' }];
export const answer: Message = {
  at, id: 'reply', role: 'ai', state: 'done', sources,
  text: `The agreement covers the contracted capacity. [1]\n\nReview {the offtake finding|${id('f', 1)}}.`,
};

export async function start(
  docs: Partial<DocumentService> = {},
  messages?: Pick<ConversationStore, 'load' | 'save'>,
) {
  const local = new MemoryLocal();
  const conversations = messages && { ...localConversations(local), ...messages };
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const asked = vi.fn(async () => ok({ text: answer.text, sources }));
  const store = new Store({
    repo, ai: { ...mockAi(opts, repo), answer: asked }, docs: { ...mockDocuments(opts), ...docs },
    fs: { pickFolders: null, pathFor: null, save: async () => ok('saved' as const) },
    sheets: csvCodec, session: mockSession(opts), local, clock, ids, conversations,
  });
  await store.boot();
  expect((await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] })).ok).toBe(true);
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId, { gaps: false });
  const scope: Scope = { kind: 'deal', dealId };
  const navigate = vi.fn();
  return { store, scope, dealId, navigate, asked };
}
