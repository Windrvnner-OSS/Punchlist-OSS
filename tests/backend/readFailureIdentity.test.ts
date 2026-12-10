import { expect, it, vi } from 'vitest';
import { AgentRun } from '../../src/backend/agentRun';
import { search } from '../../src/backend/agentSearch';
import { checkedRecords } from '../../src/backend/aiRepositoryReads';
import { meaningRecords } from '../../src/backend/meaningRecords';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { errorChainText, fail, type Failure } from '../../src/domain/result';

import { kitWith } from './agentCheckToolsKit';
import { deal, doc, finding, heardAs, Mem, question, setup } from './reviewKit';

const refusal = {
  kind: 'rejected', message: 'Read refused', recordId: 'record-exact', cause: 'Service (model): exact detail',
} as const;

it('B7 repository rethrow preserves the failing target (check read)', () => {
  expect(() => checkedRecords(fail(refusal), { dealId: 'deal-exact', recordId: 'fallback' }))
    .toThrow(expect.objectContaining({ ...refusal, dealId: 'deal-exact' }));
});

it('B7 repository rethrow preserves the failing target (meaning rank)', async () => {
  const search: MeaningSearch = {
    needs: async () => false,
    put: async () => undefined,
    cover: async () => undefined,
    rank: async () => ({ result: fail(refusal), status: null }),
    endIngestion: async () => undefined,
    close: async () => undefined,
  };
  const result = meaningRecords(search)('deal-exact', 'qa', 'insurance', [{ id: 'q1', text: 'Insurance coverage' }]);
  await expect(result).rejects.toMatchObject({
    kind: 'rejected', recordId: 'record-exact', dealId: 'deal-exact', cause: refusal,
  });
  await result.catch((error) => expect(errorChainText(error)).toContain(refusal.cause));
});


type Unreachable = Extract<Failure, { kind: 'unreachable' }>;

it.each([
  { reason: 'quota', stopped: false },
  { reason: 'stopped', stopped: true },
] as const)('D1 thrown Failure keeps fields (document search $reason)', async ({ reason, stopped }) => {
  const error: Unreachable = { ...refusal, kind: 'unreachable', reason, dealId: 'deal-exact' };
  const { kit } = kitWith(() => null, {
    words: () => new Set<string>(),
    ranking: async () => fail(error),
  });
  const question = {
    deals: ['deal-exact'], withDeal: true, model: 'test', about: '', message: '', history: '', must: {},
  };
  const progress = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  const run = new AgentRun(kit, question, progress, { width: 1, searchPage: 1, chars: 100, limit: 200 });
  await expect(search(run, 'documents', 'insurance')).rejects.toMatchObject({
    ...error, code: 'unreachable', stopCut: stopped,
  });
});


async function findingResponseFixture() {
  const source = doc(1, 'Credit Agreement.pdf', { words: ['credit', 'margin'] });
  const findingId = 'f_1';
  const questionId = 'q_7';
  const fixture = setup(() => 'x', { d1: [source] }, {
    shared: new Mem(), installId: 'pc', hears: (call) => heardAs(call, `F1 ${questionId}`),
    verify: () => ({ stands: false }),
  });
  const { repo } = fixture;
  await deal(repo);
  await finding(repo, findingId, 'Margin differs from the term sheet', {
    sources: [{ doc: source.name, loc: 'p. 2', docId: source.docId }],
  });
  await question(repo, questionId, 7, 'What margin was agreed?', 'The margin was corrected to 2.25%.');
  return { ...fixture, findingId, questionId };
}

it('B7 repository rethrow preserves the failing target (finding mark)', async () => {
  const { ai, repo, findingId } = await findingResponseFixture();
  const transaction = repo.transaction.bind(repo);
  vi.spyOn(repo, 'transaction').mockImplementation((change) =>
    change.writes.some((write) => write.id === findingId)
      ? Promise.resolve(fail(refusal)) : transaction(change));
  const result = await ai.responses('d1');
  expect(result).toMatchObject({ ok: false, error: {
    kind: 'failed', recordId: refusal.recordId, dealId: 'd1', findingId,
    cause: expect.stringContaining(refusal.cause),
  } });
});

it('B7 repository rethrow preserves the failing target (responses read)', async () => {
  const { ai, repo, findingId, questionId } = await findingResponseFixture();
  const list = repo.list.bind(repo);
  let questionReads = 0;
  vi.spyOn(repo, 'list').mockImplementation((kind, scope) =>
    kind === 'question' && ++questionReads === 2
      ? Promise.resolve(fail({ ...refusal, recordId: questionId })) : list(kind, scope));
  const result = await ai.responses('d1');
  expect(result).toMatchObject({ ok: false, error: {
    kind: 'failed', recordId: questionId, dealId: 'd1', findingId,
    cause: expect.stringContaining(refusal.cause),
  } });
});


it('D1 thrown Failure keeps fields (AI opening maps unreachable and quota)', async () => {
  const { ai, repo } = await findingResponseFixture();
  const get = repo.get.bind(repo);
  vi.spyOn(repo, 'get').mockImplementation((kind, id) => kind === 'deal'
    ? Promise.resolve(fail({ ...refusal, kind: 'unreachable', reason: 'quota', dealId: 'd1' })) : get(kind, id));
  const result = await ai.firstPass('d1');
  expect(result).toMatchObject({ ok: false, error: {
    recordId: refusal.recordId, dealId: 'd1', reason: 'quota', cause: expect.stringContaining(refusal.cause),
  } });
});

it('B7 response-read connector outage keeps the existing classification', async () => {
  const { ai, repo, questionId } = await findingResponseFixture();
  const list = repo.list.bind(repo);
  let questionReads = 0;
  vi.spyOn(repo, 'list').mockImplementation((kind, scope) =>
    kind === 'question' && ++questionReads === 2
      ? Promise.resolve(fail({
        ...refusal, kind: 'unreachable', reason: 'quota', recordId: questionId,
      })) : list(kind, scope));
  const result = await ai.responses('d1');
  expect(result).toMatchObject({ ok: false, error: {
    kind: 'unreachable', reason: 'quota', recordId: questionId, dealId: 'd1',
    cause: expect.stringContaining(refusal.cause),
  } });
});

it('B7 repository rethrow preserves the failing target (reading before mark)', async () => {
  const { ai, repo, findingId } = await findingResponseFixture();
  const get = repo.get.bind(repo);
  vi.spyOn(repo, 'get').mockImplementation((kind, id) =>
    kind === 'finding' && id === findingId
      ? Promise.resolve(fail(refusal)) : get(kind, id));
  const result = await ai.responses('d1');
  expect(result).toMatchObject({ ok: false, error: {
    kind: 'failed', recordId: refusal.recordId, dealId: 'd1', findingId,
    cause: expect.stringContaining(refusal.cause),
  } });
});
