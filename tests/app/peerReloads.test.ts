// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { CreateFinding, DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { fail } from '../../src/domain/result';
import type { LogRepository } from '../../src/backend/logRepository';
import { followDeals } from '../../src/app/indexing';
import { ready, change } from './peerReloadKit';
import { auditScale } from '../fixtures/auditScale';

function readGate() {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { start, started, held, release };
}

async function withFinding() {
  const app = await ready();
  // Derived replies are independent publications; these controls isolate the record-watch notification.
  vi.spyOn(app.store.services.ai, 'gaps').mockImplementation(() => new Promise(() => {}));
  expect((await app.store.dispatch(CreateFinding, {
    dealId: app.dealId, title: 'Original finding', workstream: 'Legal', body: ['Original detail'],
  })).ok).toBe(true);
  const findingId = Object.keys(app.store.get().findings)[0];
  return { ...app, findingId };
}

it('notifies every watcher for each applied finding batch before the next batch', async () => {
  const app = await withFinding();
  const main: string[] = [];
  const secondary: string[] = [];
  app.store.subscribe((state) => main.push(state.findings[app.findingId].title));
  app.store.subscribe((state) => secondary.push(state.findings[app.findingId].title));
  await change(app, 'finding', app.findingId, { title: 'Peer changed it' });
  expect(main).toEqual(['Peer changed it']);
  expect(secondary).toEqual(main);
  await change(app, 'finding', app.findingId, { title: 'Original finding' });
  expect(main).toEqual(['Peer changed it', 'Original finding']);
  expect(secondary).toEqual(main);
  expect(app.store.get().findings[app.findingId].rev).toBe(3);
});

it('notifies watchers immediately for each applied question batch', async () => {
  const app = await ready();
  const observed: string[] = [];
  app.store.subscribe((state) => observed.push(state.questions[app.questionId].text));
  await change(app, 'question', app.questionId, { text: 'Peer changed it' });
  await change(app, 'question', app.questionId, { text: 'Original question' });
  expect(observed).toEqual(['Peer changed it', 'Original question']);
});

it('keeps indexing transition watchers immediate, including their state cleanup', async () => {
  const app = await ready();
  const stop = followDeals(app.store);
  app.store.setIndexing(app.dealId, { folders: [], log: ['Working'] });
  const stages: string[] = [];
  app.store.subscribe((state) => {
    const stage = state.deals[app.dealId].stage;
    if (stages.at(-1) !== stage) stages.push(stage);
  });
  try {
    await change(app, 'deal', app.dealId, { stage: 'indexing' });
    expect(app.store.get().indexing[app.dealId]).toBeDefined();
    await change(app, 'deal', app.dealId, { stage: 'ready' });
    expect(stages).toEqual(['indexing', 'ready']);
    expect(app.store.get().indexing[app.dealId]).toBeUndefined();
  } finally {
    stop();
  }
});

it('a local finding save starts from the latest applied peer revision', async () => {
  const app = await withFinding();
  await change(app, 'finding', app.findingId, { title: 'Peer wording' });
  const observed: string[] = [];
  app.store.subscribe((state) => observed.push(state.findings[app.findingId].title));
  expect((await app.store.dispatch(EditFinding, {
    dealId: app.dealId, findingId: app.findingId, title: 'A newer local title', workstream: 'Legal',
    body: ['Original detail'],
  })).ok).toBe(true);
  expect(observed.at(-1)).toBe('A newer local title');
  expect(app.store.get().findings[app.findingId].rev).toBe(3);
});

it('a local finding deletion keeps the latest peer record in its tombstone', async () => {
  const app = await withFinding();
  const observed: (string | null)[] = [];
  app.store.subscribe((state) => observed.push(state.findings[app.findingId]?.title ?? null));
  await change(app, 'finding', app.findingId, { title: 'Keep this peer wording in Deleted' });
  expect((await app.store.dispatch(DeleteFinding, {
    dealId: app.dealId, findingId: app.findingId,
  })).ok).toBe(true);
  expect(app.store.get().findings[app.findingId]).toBeUndefined();
  expect(app.store.get().tombstones[app.findingId].snapshot).toMatchObject({
    title: 'Keep this peer wording in Deleted',
  });
  expect(observed.at(-1)).toBeNull();
});

it('does not replay an earlier finding batch to a new subscription', async () => {
  const app = await withFinding();
  const first = vi.fn();
  const stop = app.store.subscribe(first);
  await change(app, 'finding', app.findingId, { title: 'First arrival' });
  stop();
  const next = vi.fn();
  app.store.subscribe(next);
  expect(next).not.toHaveBeenCalled();
  await change(app, 'finding', app.findingId, { title: 'Second arrival' });
  expect(first).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    findings: { [app.findingId]: expect.objectContaining({ title: 'Second arrival' }) },
  }));
});

it('shows the latest revision in a burst and keeps questions whose peer reads fail', async () => {
  const app = await withFinding();
  const { store, dealId, findingId, questionId } = app;
  const repo = app.backend.repo as LogRepository;
  expect((await store.dispatch(CreateQuestion, { dealId, text: 'Another question' })).ok).toBe(true);
  const otherId = Object.keys(store.get().questions).find((id) => id !== questionId)!;
  const finding = store.get().findings[findingId];
  for (const [offset, title] of ['First revision', 'Latest revision'].entries()) {
    expect((await repo.transaction({
      writes: [{ kind: 'finding', id: findingId, data: { ...finding, title }, expectedRev: finding.rev + offset }],
    })).ok).toBe(true);
  }
  const repoGet = store.services.repo.get.bind(store.services.repo);
  const reads = vi.spyOn(store.services.repo, 'get').mockImplementation(async (kind, id) => {
    if (id === questionId) return fail({ kind: 'failed', message: 'Read failed' });
    if (id === otherId) throw new Error('Read threw');
    return repoGet(kind, id);
  });
  const titles: string[] = [];
  store.subscribe((state) => titles.push(state.findings[findingId].title));
  repo.announce('question', questionId);
  repo.announce('finding', findingId);
  repo.announce('question', otherId);
  repo.announce('finding', findingId);
  await expect.poll(() => titles.at(-1)).toBe('Latest revision');
  expect(titles).toEqual(['Latest revision']);
  expect(store.get().findings[findingId].rev).toBe(finding.rev + 2);
  expect(store.get().questions[questionId].text).toBe('Original question');
  expect(store.get().questions[otherId].text).toBe('Another question');
  expect(reads.mock.calls.filter(([kind, id]) => kind === 'finding' && id === findingId)).toHaveLength(1);
});

it('publishes successive peer batches in order and keeps state changed while a read was pending', async () => {
  const { store, findingId, backend } = await withFinding();
  const repo = backend.repo as LogRepository;
  const read = store.services.repo.get.bind(store.services.repo);
  const gate = readGate();
  vi.spyOn(store.services.repo, 'get').mockImplementationOnce(async (kind, id) => {
    const result = await read(kind, id);
    gate.start();
    await gate.held;
    return result;
  });
  const finding = store.get().findings[findingId];
  const save = (title: string, expectedRev: number) => repo.transaction({
    writes: [{ kind: 'finding', id: findingId, data: { ...finding, title }, expectedRev }],
  });
  expect((await save('First batch', finding.rev)).ok).toBe(true);
  repo.announce('finding', findingId);
  await gate.started;
  const observed: string[] = [];
  const stop = store.subscribe((state) => observed.push(state.findings[findingId].title));
  try {
    expect((await save('Second batch', finding.rev + 1)).ok).toBe(true);
    repo.announce('finding', findingId);
    store.activity({ reassessing: [findingId] });
    const latestActivity = store.get().activity;
    observed.length = 0;
    gate.release();
    await expect.poll(() => store.get().findings[findingId].title).toBe('Second batch');
    expect(observed).toEqual(['First batch', 'Second batch']);
    expect(store.get().activity).toBe(latestActivity);
  } finally {
    gate.release();
    stop();
  }
});

it('keeps a saved edit and rereads the finding whose older peer read was held', async () => {
  const { store, dealId, findingId, backend } = await withFinding();
  const repo = backend.repo as LogRepository;
  const read = store.services.repo.get.bind(store.services.repo);
  const gate = readGate();
  let findingReads = 0;
  const reads = vi.spyOn(store.services.repo, 'get').mockImplementation(async (kind, id) => {
    const result = await read(kind, id);
    if (kind === 'finding' && id === findingId && ++findingReads === 1) {
      gate.start();
      await gate.held;
    }
    return result;
  });
  repo.announce('finding', findingId);
  await gate.started;
  try {
    expect((await store.dispatch(EditFinding, {
      dealId, findingId, title: 'Saved locally', body: ['Original detail'], workstream: 'Legal',
    })).ok).toBe(true);
    expect(findingReads).toBe(1);
  } finally {
    gate.release();
  }
  await store.refreshSync();
  expect(store.get().findings[findingId].title).toBe('Saved locally');
  expect(reads.mock.calls.filter(([kind, id]) => kind === 'finding' && id === findingId)).toHaveLength(2);
});

it.each([false, true])('continues after a peer subscriber throws (explicit sync: %s)', async (explicitSync) => {
  const { store, backend, dealId, questionId } = await ready();
  const repo = backend.repo as LogRepository;
  const question = store.get().questions[questionId];
  const deal = store.get().deals[dealId];
  expect((await repo.transaction({
    writes: [
      { kind: 'question', id: questionId, data: { ...question, text: 'Peer question' }, expectedRev: question.rev },
      { kind: 'deal', id: dealId, data: { ...deal, name: 'Peer deal' }, expectedRev: deal.rev },
    ],
  })).ok).toBe(true);
  const stop = store.subscribe((state) => {
    if (state.questions[questionId].text !== 'Peer question') return;
    stop();
    repo.announce('deal', dealId);
    throw new Error('Subscriber failed');
  });
  try {
    repo.announce('question', questionId);
    if (explicitSync) await expect(store.refreshSync()).resolves.toBeUndefined();
    await expect.poll(() => store.get().deals[dealId].name).toBe('Peer deal');
    expect(store.get().questions[questionId].text).toBe('Peer question');
  } finally {
    stop();
  }
});

it('applies the next queued record when the previous batch fails during filtering', async () => {
  const { store, backend, dealId, questionId } = await ready();
  const repo = backend.repo as LogRepository;
  const deal = store.get().deals[dealId];
  expect((await repo.transaction({
    writes: [{ kind: 'deal', id: dealId, data: { ...deal, name: 'Later peer deal' }, expectedRev: deal.rev }],
  })).ok).toBe(true);
  const filter = vi.spyOn(store as unknown as { peerReadStillCurrent(): boolean }, 'peerReadStillCurrent')
    .mockImplementationOnce(() => {
      repo.announce('deal', dealId);
      throw new Error('Peer filter failed');
    });
  try {
    repo.announce('question', questionId);
    await store.refreshSync();
    expect(store.get().deals[dealId].name).toBe('Later peer deal');
  } finally {
    filter.mockRestore();
  }
});

it('refreshes the cache once and gaps once per loaded deal with 120 findings in one deal', async () => {
  const { store, backend, dealId, findingId } = await withFinding();
  expect((await store.dispatch(CreateDeal, { name: 'Another loaded deal', folders: [] })).ok).toBe(true);
  const otherDealId = Object.keys(store.get().deals).find((id) => id !== dealId)!;
  await store.loadDeal(otherDealId, { gaps: false });
  const repo = backend.repo as LogRepository;
  const finding = store.get().findings[findingId];
  const writes = Array.from({ length: 121 }, (_, index) => {
    const id = `f_${String(index + 1).padStart(26, '0')}`;
    const data = { ...finding, id, title: `Peer finding ${index + 1}`, dealId: index === 120 ? otherDealId : dealId };
    return { kind: 'finding' as const, id, data, expectedRev: null };
  });
  expect((await repo.transaction({ writes })).ok).toBe(true);
  const refreshGaps = vi.spyOn(store, 'refreshGaps');
  const touchCached = vi.spyOn(store, 'touchCached');
  for (const { id } of writes) repo.announce('finding', id);
  await store.refreshSync();
  const applied = writes.filter(({ id }) => store.get().findings[id]);
  expect(applied).toHaveLength(121);
  expect(touchCached).toHaveBeenCalledTimes(1);
  expect(refreshGaps.mock.calls.map(([id]) => id).sort()).toEqual([dealId, otherDealId].sort());
});

it('refreshes the loaded deal’s gaps after a peer deletes its finding', async () => {
  const { store, backend, dealId, findingId } = await withFinding();
  const repo = backend.repo as LogRepository;
  const finding = store.get().findings[findingId];
  const refresh = vi.spyOn(store, 'refreshGaps');
  expect((await repo.transaction({
    writes: [], deletes: [{ kind: 'finding', id: findingId, expectedRev: finding.rev }],
  })).ok).toBe(true);
  repo.announce('finding', findingId);
  await store.refreshSync();
  expect(store.get().findings[findingId]).toBeUndefined();
  expect(refresh).toHaveBeenCalledExactlyOnceWith(dealId);
});

it('refreshes 2,400 peer findings while two failed reads keep their predecessors', async ({ onTestFinished }) => {
  const app = await withFinding();
  const { store, dealId, findingId } = app;
  const repo = app.backend.repo as LogRepository;
  const finding = store.get().findings[findingId];
  const writes = auditScale((index) => {
    const id = `f_${String(index + 1).padStart(26, '0')}`;
    const data = { ...finding, id, dealId, title: `Original peer finding ${index}` };
    return { kind: 'finding' as const, id, data, expectedRev: null };
  });
  const refresh = async () => {
    for (const { id } of writes) repo.announce('finding', id);
    await store.refreshSync();
  };
  expect((await repo.transaction({ writes })).ok).toBe(true);
  await refresh();
  const updated = writes.map(({ id, data, kind }, index) => ({
    id, kind, data: { ...data, title: `Revised peer finding ${index}` }, expectedRev: store.get().findings[id].rev,
  }));
  expect((await repo.transaction({ writes: updated })).ok).toBe(true);

  const [first, middle, last] = [writes[0].id, writes[1199].id, writes[2399].id];
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  onTestFinished(() => installErrorNotes(undefined));
  const read = store.services.repo.get.bind(store.services.repo);
  const reads = vi.spyOn(store.services.repo, 'get').mockImplementation(async (kind, id) => {
    if (id === first) return fail({ kind: 'failed', message: 'First record denied', cause: 'Share unavailable' });
    if (id === last) throw new Error('Last record denied', { cause: new Error('Share unavailable') });
    return read(kind, id);
  });
  await refresh();
  expect(store.get().findings[first].title).toBe('Original peer finding 0');
  expect(store.get().findings[middle].title).toBe('Revised peer finding 1199');
  expect(store.get().findings[last].title).toBe('Original peer finding 2399');
  expect(writes.filter(({ id }) => store.get().findings[id].title.startsWith('Revised'))).toHaveLength(2398);
  const diagnostic = notes.filter(({ what }) => what === 'reading a record another PC changed');
  expect(diagnostic.map(({ text }) => text).sort()).toEqual([
    'First record denied: Share unavailable', 'Last record denied: Share unavailable',
  ]);

  reads.mockRestore();
  const retry = vi.spyOn(store.services.repo, 'get');
  repo.announce('finding', first);
  repo.announce('finding', last);
  await store.refreshSync();
  expect(retry.mock.calls.filter(([kind]) => kind === 'finding')).toEqual([['finding', first], ['finding', last]]);
  expect(writes.map(({ id }) => store.get().findings[id].title)).toEqual(updated.map(({ data }) => data.title));
}, 20_000);
