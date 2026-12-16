// @vitest-environment node
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { Mem, memRepo } from '../adapters/memRepo';
import type { Transaction } from '../../src/ports';
import { ask, doc, itemsIn, setup } from './reviewKit';
import { fail } from '../../src/domain/result';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const unavailable = 'Repository unavailable';
const refused = () => fail({ kind: 'failed', message: unavailable });
const failedRead = (mode: 'rejected' | 'failed result') => mode === 'rejected'
  ? Promise.reject(new Error(unavailable)) : Promise.resolve(refused());


async function fixture(affected = false) {
  const repo = memRepo();
  const source = doc(1, 'Credit agreement.pdf', { summary: 'The agreement sets the lock-up ratio.' });
  const arrival = doc(2, 'Waiver letter.pdf', { summary: 'Lenders waive the lock-up test.' });
  const records = affected ? [source] : [];
  const service = new StandInService(({ prompt }) => JSON.stringify({
    affected: prompt.includes('Which of them could the new documents change?')
      ? [`f_0 ${arrival.docId}`] : affected ? ['f_0 q_2004'] : [],
    paragraphs: ['A summary.'],
    stands: false,
  }));
  const keeper = new StoreKeeper(service, new Mem());
  const docs = withEvidenceDocs({
    records: () => records,
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    attachedRoom: () => 'Attachments',
  });
  const ai = nodeAi({ repo, service, keeper, docs, retry: { sleep: async () => {} } });
  const deal = { id: 'd1', name: 'Project Recovery' };
  const texts = portfolioQuestions();
  const findings: Transaction['writes'] = texts.slice(0, 105).map((title, index) => ({
    kind: 'finding', id: `f_${index}`, expectedRev: null,
    data: {
      id: `f_${index}`, dealId: deal.id, title, status: 'open', body: [],
      sources: affected && index === 0 ? [{ doc: source.name, docId: source.docId, loc: 'p. 2' }] : [],
    },
  }));
  const questions: Transaction['writes'] = texts.slice(0, 2_005).map((text, index) => ({
    kind: 'question', id: `q_${index}`, expectedRev: null,
    data: { id: `q_${index}`, dealId: deal.id, n: index + 1, text },
  }));
  const response = questions.at(-1)!;
  response.data = {
    ...response.data as object, response: 'The lender consent was signed on May 16 and is in the financing folder.',
  };
  const writes = [...findings, ...questions];
  expect(await repo.transaction({
    writes: [{ kind: 'deal', id: deal.id, data: deal, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: deal.id }] },
  })).toMatchObject({ ok: true });
  expect(await repo.transaction({
    writes, index: { dealId: deal.id, add: writes.map(({ kind, id }) => ({ kind, id })) },
  })).toMatchObject({ ok: true });
  return { ai, repo, service, response, records, arrival };
}

it.each(['rejected', 'failed result'] as const)('hears a saved response after a %s read recovers', async (mode) => {
  const { ai, repo, response, service } = await fixture();
  try {
    const list = repo.list.bind(repo);
    const broken = vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => {
      if (kind === 'question') return failedRead(mode);
      return list(kind, dealId);
    });
    await expect(ai.responses('d1')).resolves.toMatchObject({
      ok: false, error: { message: 'The responses could not be looked at' },
    });
    expect(service.calls).toHaveLength(0);
    broken.mockRestore();
    await expect(ai.responses('d1')).resolves.toEqual({ ok: true, value: { heard: [response.id], marked: [] } });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it.each(['rejected', 'failed result'] as const)('reports a %s read in reassessment and drafting', async (mode) => {
  const { ai, repo, service } = await fixture();
  try {
    const list = repo.list.bind(repo);
    vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => {
      if (kind === 'question') return failedRead(mode);
      return list(kind, dealId);
    });
    // the answered questions are read through the repository's own lookup, which a real repository provides
    vi.spyOn(repo, 'draftAnswerCandidates').mockImplementation(() => failedRead(mode));
    await expect(ai.reassess({ dealId: 'd1', findingId: 'f_0' })).resolves.toMatchObject({
      ok: false, error: { message: unavailable },
    });
    const draft = ai.draft({ dealId: 'd1', questionId: 'q_0', questionText: 'What is the ratio?' });
    await expect(draft).resolves.toMatchObject({
      ok: false, error: { message: unavailable },
    });
    expect(service.calls).toHaveLength(0);
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('leaves a response to retry if the questions cannot be read while verifying its finding', async () => {
  const { ai, repo, response } = await fixture(true);
  try {
    const list = repo.list.bind(repo);
    let reads = 0;
    const broken = vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => {
      if (kind === 'question' && ++reads > 1) return Promise.reject(new Error(unavailable));
      return list(kind, dealId);
    });
    await expect(ai.responses('d1')).resolves.toMatchObject({
      ok: false, error: { message: 'The responses could not be looked at' },
    });
    broken.mockRestore();
    await expect(ai.responses('d1')).resolves.toEqual({
      ok: true, value: { heard: [response.id], marked: ['f_0'] },
    });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('leaves a finding unchecked when its responses cannot be read during a deep check', async () => {
  const { ai, repo, service } = await fixture(true);
  try {
    const list = repo.list.bind(repo);
    vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => {
      if (kind === 'question') return Promise.reject(new Error(unavailable));
      return list(kind, dealId);
    });
    await expect(ai.checkAll({ dealId: 'd1', deep: true })).resolves.toMatchObject({
      ok: true, value: { at: null, unchecked: { findings: 105 } },
    });
    expect(service.calls.some(({ prompt }) => prompt.includes('does it still stand as written?'))).toBe(false);
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('reports unread responses during a first pass that follows a newly arrived document', async () => {
  const { ai, repo, records, arrival } = await fixture(true);
  try {
    await expect(ai.firstPass('d1')).resolves.toMatchObject({ ok: true });
    records.push(arrival);
    const list = repo.list.bind(repo);
    const broken = vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => {
      if (kind === 'question') return Promise.reject(new Error(unavailable));
      return list(kind, dealId);
    });
    await expect(ai.firstPass('d1')).resolves.toMatchObject({ ok: false, error: { message: unavailable } });
    broken.mockRestore();
    await expect(ai.firstPass('d1')).resolves.toMatchObject({ ok: true, value: { marked: ['f_0'] } });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it.each(['deal', 'finding', 'question'] as const)('reports an unread %s before asking', async (kind) => {
  const { ai, repo, service } = await fixture();
  try {
    if (kind === 'deal') vi.spyOn(repo, 'list').mockResolvedValue(refused());
    else vi.spyOn(repo, 'get').mockResolvedValue(refused());
    const input = ask('What was agreed?', kind === 'deal' ? { dealId: undefined }
      : kind === 'finding' ? { findingId: 'f_0' } : { questionId: 'q_0' });
    await expect(ai.answer(input)).resolves.toMatchObject({ ok: false, error: { message: unavailable } });
    expect(service.calls).toHaveLength(0);
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('refuses to write a memo without its saved deal facts', async () => {
  const { ai, repo } = await fixture(true);
  try {
    vi.spyOn(repo, 'get').mockResolvedValue(refused());
    await expect(ai.memo('d1')).resolves.toMatchObject({ ok: false, error: { message: unavailable } });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('reports unavailable firm-list order when showing a saved checklist', async () => {
  const { ai, repo } = await fixture();
  try {
    const dealId = 'd_01HZZZZZZZZZZZZZZZZ0000000';
    const id = 'i_012345678901234567890123';
    const data = await repo.transaction({
      writes: [{
        kind: 'item', id, expectedRev: null,
        data: { id, dealId, text: 'Confirm the lender waiver', createdAt: '', updatedAt: '' },
      }],
      index: { dealId, add: [{ kind: 'item', id }] },
    });
    expectOk(data);
    const list = repo.list.bind(repo);
    vi.spyOn(repo, 'list').mockImplementation((kind, deal) => kind === 'firmList'
      ? Promise.resolve(refused()) : list(kind, deal));
    await expect(ai.progress(dealId)).resolves.toMatchObject({
      ok: false, error: { message: expect.stringContaining(unavailable) },
    });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it.each(['finding', 'tombstone', 'fixed finding'] as const)('leaves a finding unwritten if the %s read fails',
  async (kind) => {
    const source = doc(1, 'Credit Agreement.pdf', { summary: 'The debt ratio differs from the term sheet.' });
    const item = { id: 'i1', text: 'Confirm the debt ratio is the same in both agreements' };
    let checking = false;
    const { ai, repo } = setup((call) => {
      const items = itemsIn(call).map(({ tag }) => ({
        id: tag, result: 'finding', title: 'Debt ratio differs', workstream: 'Legal',
        body: ['The credit agreement sets a different ratio. [^1]'],
        sources: [{ doc: source.docId, page: 1 }],
      }));
      if (items.length) checking = true;
      return { items };
    }, { d1: [source] }, {
      checklist: () => ({ broad: [item], product: [], sector: [] }),
      flags: () => 'finding',
    });
    try {
      expectOk(await repo.transaction({
        writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Project Recovery' }, expectedRev: null }],
      }));
      const list = repo.list.bind(repo);
      const get = repo.get.bind(repo);
      vi.spyOn(repo, 'get').mockImplementation((entry, id) =>
        kind === 'fixed finding' && entry === 'finding' && checking ? Promise.resolve(refused()) : get(entry, id));
      vi.spyOn(repo, 'list').mockImplementation((entry, dealId) => {
        if (entry !== kind || !checking) return list(entry, dealId);
        checking = false;
        return Promise.resolve(refused());
      });
      const outcome = await ai.firstPass('d1');
      expect(outcome).toMatchObject({ ok: false, error: { message: unavailable } });
      expect(await list('finding', 'd1')).toEqual({ ok: true, value: [] });
    } finally {
      await ai.close();
    }
  },
);

it('reports an unread finding when a saved response would otherwise mark it', async () => {
  const { ai, repo } = await fixture(true);
  try {
    const get = repo.get.bind(repo);
    vi.spyOn(repo, 'get').mockImplementation((kind, id) => kind === 'finding'
      ? Promise.resolve(refused()) : get(kind, id));
    await expect(ai.responses('d1')).resolves.toMatchObject({ ok: false });
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('preserves the failed deal read from a first pass', async () => {
  const { ai, repo } = await fixture(true);
  try {
    vi.spyOn(repo, 'get').mockResolvedValue(refused());
    await expect(ai.firstPass('d1')).resolves.toEqual(refused());
  } finally {
    await ai.close();
    await repo.close();
  }
});

it.each([2, 3])('reports a failed %s repository read during a first pass', async (failedReadNumber) => {
  const source = doc(1, 'Facility agreement.pdf');
  const item = { id: 'i1', text: 'Confirm the lender consent was signed' };
  const { ai, repo } = setup(() => ({}), { d1: [source] }, {
    checklist: () => ({ broad: [item], product: [], sector: [] }),
  });
  try {
    await repo.transaction({
      writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Project Recovery' }, expectedRev: null }],
    });
    const list = repo.list.bind(repo);
    let reads = 0;
    vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => kind === 'finding' && ++reads === failedReadNumber
      ? Promise.resolve(refused()) : list(kind, dealId));
    await expect(ai.firstPass('d1')).resolves.toEqual(refused());
  } finally {
    await ai.close();
  }
});

it.each(['one deal', 'several deals'])('reports unread search sections across %s', async (scope) => {
  const { ai, repo, calls } = setup((_call, turn) => turn === 1
    ? { tool: 'search', what: 'qa', query: 'lender consent' }
    : { text: 'The log could not be read.', sources: [] }, { d1: [doc(1, 'Facility agreement.pdf')], d2: [] });
  try {
    vi.spyOn(repo, 'list').mockRejectedValue(new Error(unavailable));
    const get = repo.get.bind(repo);
    vi.spyOn(repo, 'get').mockImplementation((kind, id) => scope === 'one deal' && kind === 'deal' && id === 'd1'
      ? get(kind, id) : Promise.reject(new Error(unavailable)));
    const where = scope === 'one deal' ? {} : { dealId: undefined, dealIds: ['d1', 'd2'] };
    await expect(ai.answer(ask('Search for lender consent', where))).resolves.toMatchObject({ ok: true });
    expect(calls[1].prompt).toMatch(/Questions in another deal.*could not be read just now/);
  } finally {
    await ai.close();
  }
});

it('preserves a failed deal memory read before starting a chat', async () => {
  const { ai, repo, all } = setup(() => ({ text: 'The lender signed.', sources: [] }), {});
  try {
    const get = repo.get.bind(repo);
    vi.spyOn(repo, 'get').mockImplementation((kind, id) => kind === 'deal' && id === 'd1'
      ? Promise.reject(new Error(unavailable)) : get(kind, id));
    await expect(ai.answer(ask('What did the lender sign?'))).resolves.toEqual(refused());
    expect(all).toHaveLength(0);
  } finally {
    await ai.close();
  }
});
