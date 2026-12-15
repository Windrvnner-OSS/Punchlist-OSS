import { waitForStep } from '../deadlines';
import { callHosted } from '../host/hostedCatalogCall';
// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { AddFolders } from '../../src/app/commands/deals';
import { watchIndexing } from '../../src/app/indexing';
import { wordIndex } from '../../src/backend/wordIndex';
import { type MeaningPc, openMeaningPc, peerDocumentJournal } from '../backend/meaningTwoHostKit';
import { RequestDraft } from '../../src/app/commands/drafts';
import { Operation } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../host/dispatchCatalogFixture';
import { deferred, fixture, processTimeout } from '../host/hostLifecycleHarness';

test('a portfolio reserves 120 distinct draft targets independently and releases every key', async () => {
  let input: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = input;
    await store.loadDeal(dealId);
    const { questions, conflicts } = store.get();
    expect(Object.keys(questions)).toHaveLength(2376);
    expect(Object.keys(conflicts)).toHaveLength(101);
    const targets = Object.keys(questions).filter((id) => !conflicts[id]).slice(-120);
    const release = deferred<void>();
    const entered = deferred<void>();
    const drafting = new Set<string>();
    store.services.ai.draft = async ({ questionId }) => {
      drafting.add(questionId);
      if (drafting.size === targets.length) entered.resolve();
      await release.promise;
      return ok({ status: 'none', text: '', sources: [] });
    };
    const request = (questionId: string) => host.accept(({ store }) =>
      callHosted(store, { name: 'RequestQuestionDraft', input: { dealId, questionId } }));
    const first = Promise.all(targets.map((questionId) => host.accept(({ store }) =>
      store.dispatch(RequestDraft, { dealId, questionId }))));
    const duplicates = targets.filter((_, index) => index % 10 === 0)
      .map(request);
    try {
      for (const result of await first) resultValue(result);
      for (const result of await Promise.all(duplicates)) {
        expect(result).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'busy' } });
      }
      await waitForStep(entered.promise, 'all 120 draft model calls to start');
      expect(drafting).toEqual(new Set(targets));
    } finally {
      release.resolve();
      await Promise.allSettled([first, ...duplicates]);
      await store.quiesce();
    }
    const retried = await Promise.all(targets.map(request));
    for (const [index, result] of retried.entries()) {
      expect(resultValue(result)).toMatchObject({ data: { questionId: targets[index], outcome: 'noAnswer' } });
    }
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);

test(
  'a pair of hosted sessions settle one cold portfolio interruption with its original ID',
  async () => {
    let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
    await withCatalogHost(async (host) => {
      const { store, backend } = host.active()!;
      const { dealId, questionId } = input;
      const repo = backend.repo;
      const row = resultValue(await repo.get('question', questionId))!;
      const opId = store.services.ids.next('op');
      const operation = Operation.parse({
        id: opId, dealId, command: 'EditQuestionField', state: 'interrupted',
        input: { dealId, questionId, field: 'text', value: 'Recovered portfolio question' },
        targets: [questionId], baseRevs: { [questionId]: row.rev }, startedAt: store.services.clock.now(),
      });
      resultValue(await repo.transaction({ writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }] }));
      const before = resultValue(await repo.list('question', dealId));
      const journalBefore = resultValue(await repo.list('op')).filter(({ id }) => id !== opId);
      expect(resultValue(await repo.get('op', opId))?.envelope.data).toEqual(operation);
      expect(store.get().dealLoad[dealId]).toBeUndefined();
      const first = createCatalogSession(store);
      const second = createCatalogSession(store);
      const request = { name: 'Retry', input: { opId } };
      const retry = first.dispatch(request);
      await expect(second.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'busy' },
      });
      await expect(retry).resolves.toMatchObject({ ok: true, value: { kind: 'command', opId } });
      expect(store.get().dealLoad[dealId]).toBe('loaded');
      expect(Object.keys(store.get().questions)).toHaveLength(2376);
      expect(Object.keys(store.get().conflicts)).toHaveLength(101);
      const previous = new Map(before.map((each) => [each.id, each.rev]));
      const after = resultValue(await repo.list('question', dealId));
      expect(after.filter((each) => previous.get(each.id) !== each.rev).map((each) => each.id))
        .toEqual([questionId]);
      expect(store.get().questions[questionId].text).toBe('Recovered portfolio question');
      const journalAfter = resultValue(await repo.list('op'));
      expect(journalAfter.filter(({ id }) => id !== opId)).toEqual(journalBefore);
      expect(journalAfter.find(({ id }) => id === opId)?.envelope.data).toMatchObject({ id: opId, state: 'succeeded' });
    }, async (options) => { input = await seedCatalogPortfolio(options); });
  }, processTimeout,
);

test('a cold SearchAllDeals and full open share the portfolio record reads', async () => {
  let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId } = input;
    const repo = backend.repo;
    const before = resultValue(await repo.list('question', dealId));
    const list = repo.list.bind(repo);
    const responses = vi.spyOn(store.services.ai, 'responses').mockResolvedValue(ok({ heard: [], marked: [] }));
    const entered = deferred<void>();
    const release = deferred<void>();
    let reads = 0;
    const loading = vi.spyOn(repo, 'list').mockImplementation(async (kind, owner) => {
      if (kind === 'question' && owner === dealId) {
        reads++;
        entered.resolve();
        await release.promise;
      }
      return list(kind, owner);
    });
    const searcher = createCatalogSession(store);
    try {
      expect(store.get().dealLoad[dealId]).toBeUndefined();
      const search = searcher.dispatch({ name: 'SearchAllDeals', input: { query: '' } });
      await waitForStep(Promise.race([search, entered.promise]),
        'the portfolio search to reply or reach the record reads');
      expect(responses).not.toHaveBeenCalled();
      const open = store.loadDeal(dealId);
      release.resolve();
      const settled = await Promise.all([search, open]);
      expect(settled[0]).toMatchObject({ ok: true });
      expect(reads).toBe(1);
      expect(responses).toHaveBeenCalledExactlyOnceWith(dealId);
      const { questions, conflicts } = store.get();
      expect(Object.keys(conflicts)).toHaveLength(101);
      expect(Object.keys(questions).sort()).toEqual(before.map(({ id }) => id).sort());
      expect(resultValue(await repo.list('question', dealId))).toEqual(before);
    } finally {
      release.resolve();
      loading.mockRestore();
      responses.mockRestore();
      searcher.dispose();
    }
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);

const query = 'escrow';

async function portfolioResults(pc: MeaningPc) {
  const search = resultValue(await pc.catalog.dispatch({ name: 'SearchAllDeals', input: { query } }));
  const { questions, conflicts } = pc.store.get();
  expect(Object.keys(questions)).toHaveLength(2376);
  expect(Object.keys(conflicts)).toHaveLength(101);
  const ranked = await pc.command('docs', '--query', query);
  expect(ranked).toMatchObject({ status: 0, body: { ok: true, data: { total: 2 } } });
  return { questions, conflicts, search, ranked };
}

async function indexPortfolioRoom(pc: MeaningPc, dealId: string, room: string) {
  mkdirSync(room);
  writeFileSync(path.join(room, 'Schedule A.csv'), 'Clause,Term\nEscrow,Annual\n');
  writeFileSync(path.join(room, 'Schedule B.csv'), 'Clause,Term\nCollateral,Monthly\n');
  resultValue(await pc.store.dispatch(AddFolders, {
    dealId, folders: [{ path: room, label: 'Room', files: 2, size: '1 kB' }], indexHere: true,
  }));
  await pc.backend.drain();
  await watchIndexing(pc.store, dealId);
}

function keywordScores(pc: MeaningPc, shared: string, dealId: string, ids: string[]) {
  const words = wordIndex(peerDocumentJournal(pc, shared));
  expect(words.built(dealId)).toBe(true);
  for (const id of ids) expect(words.has(dealId, id)).toBe(true);
  return words.score(dealId, new Set([query]), ids.map((docId) => ({ docId, named: new Set<string>() })));
}

test('a cold portfolio peer reuses shared words and meaning without changing proof results', async (context) => {
  const options = fixture();
  const { dealId } = await seedCatalogPortfolio(options);
  const office = await openMeaningPc(context, options.home, 'office', options.folder, 'Test user');
  const room = path.join(options.home, 'room');
  const peerRoom = path.join(options.home, 'peer-room');
  await indexPortfolioRoom(office, dealId, room);
  cpSync(room, peerRoom, { recursive: true });
  const expected = await portfolioResults(office);
  expect(office.windows().length).toBeGreaterThanOrEqual(2);
  const sharedFiles = readdirSync(options.folder);
  expect(sharedFiles).toContainEqual(expect.stringMatching(/^meaning-pack1-/));
  expect(sharedFiles).toContainEqual(expect.stringMatching(/^words-/));
  const documents = resultValue(await office.backend.docs.list!(dealId));
  const ids = documents.map(({ docId }) => docId);
  const scores = keywordScores(office, options.folder, dealId, ids);
  expect([...scores.values()].some((score) => score > 0)).toBe(true);

  const home = await openMeaningPc(context, options.home, 'home-pc', options.folder, 'Test user');
  expect(keywordScores(home, options.folder, dealId, ids)).toEqual(scores);
  resultValue(await home.catalog.dispatch({
    name: 'UseLocatedFolders', input: { dealId, placements: [{ folder: room, local: peerRoom }] },
  }));
  await home.backend.drain();
  const scanned = await home.command('scan', 'docs');
  expect(scanned, JSON.stringify(scanned)).toMatchObject({ status: 0, body: { ok: true } });
  expect(await portfolioResults(home)).toEqual(expected);
  expect(home.windows()).toHaveLength(0);
  expect(home.encode.mock.calls.some(([, kind]) => kind === 'query')).toBe(true);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
