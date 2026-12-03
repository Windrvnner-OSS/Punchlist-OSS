// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { CreateFinding, DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { fail } from '../../src/domain/result';
import type { LogRepository } from '../../src/backend/logRepository';
import { followDeals } from '../../src/app/indexing';
import { ready, change, frames } from './peerRenderKit';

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

async function list() {
  const app = await ready();
  // Derived replies are independent publications; these controls isolate the record-watch notification.
  vi.spyOn(app.store.services.ai, 'gaps').mockImplementation(() => new Promise(() => {}));
  expect((await app.store.dispatch(CreateFinding, {
    dealId: app.dealId, title: 'Original finding', workstream: 'Legal', body: ['Original detail'],
  })).ok).toBe(true);
  const findingId = Object.keys(app.store.get().findings)[0];
  app.store.ui({ route: { name: 'deal', dealId: app.dealId } });
  return { ...app, findingId };
}

it('applies each finding batch immediately while the list renders only the latest frame', async () => {
  const app = await list();
  const frame = frames();
  const ordinary: string[] = [];
  const rendered: string[] = [];
  app.store.subscribe((state) => ordinary.push(state.findings[app.findingId].title));
  app.store.subscribe((state) => rendered.push(state.findings[app.findingId].title), { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'Peer changed it' });
  expect(app.store.get().findings[app.findingId].title).toBe('Peer changed it');
  await change(app, 'finding', app.findingId, { title: 'Original finding' });
  expect(ordinary).toEqual(['Peer changed it', 'Original finding']);
  expect(app.store.get().findings[app.findingId].rev).toBe(3);
  expect(rendered).toEqual([]);
  expect(frame.request).toHaveBeenCalledTimes(1);
  frame.flush();
  expect(rendered).toEqual(['Original finding']);
});

it('renders question changes immediately even while the Findings list is open', async () => {
  const app = await list();
  const frame = frames();
  const rendered: string[] = [];
  app.store.subscribe((state) => rendered.push(state.questions[app.questionId].text), { peerFrame: true });
  await change(app, 'question', app.questionId, { text: 'Peer changed it' });
  await change(app, 'question', app.questionId, { text: 'Original question' });
  expect(rendered).toEqual(['Peer changed it', 'Original question']);
  expect(frame.request).not.toHaveBeenCalled();
});

it('keeps indexing transition observers and views immediate, including their state cleanup', async () => {
  const app = await list();
  const frame = frames();
  const stop = followDeals(app.store);
  app.store.setIndexing(app.dealId, { folders: [], log: ['Working'] });
  const stages: string[] = [];
  app.store.subscribe((state) => {
    const stage = state.deals[app.dealId].stage;
    if (stages.at(-1) !== stage) stages.push(stage);
  });
  const rendered = vi.fn();
  app.store.subscribe(rendered, { peerFrame: true });
  await change(app, 'deal', app.dealId, { stage: 'indexing' });
  expect(app.store.get().indexing[app.dealId]).toBeDefined();
  expect(rendered).toHaveBeenCalled();
  await change(app, 'deal', app.dealId, { stage: 'ready' });
  expect(stages).toEqual(['indexing', 'ready']);
  expect(app.store.get().indexing[app.dealId]).toBeUndefined();
  expect(frame.request).not.toHaveBeenCalled();
  stop();
});

it('renders each finding batch immediately on the actual finding detail route', async () => {
  const app = await list();
  app.store.ui({ route: { name: 'finding', dealId: app.dealId, findingId: app.findingId } });
  const frame = frames();
  const rendered: string[] = [];
  app.store.subscribe((state) => rendered.push(state.findings[app.findingId].title), { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'Peer changed it' });
  await change(app, 'finding', app.findingId, { title: 'Original finding' });
  expect(rendered).toEqual(['Peer changed it', 'Original finding']);
  expect(frame.request).not.toHaveBeenCalled();
});

it('flushes a pending list frame on navigation before the next detail revision', async () => {
  const app = await list();
  const frame = frames();
  const rendered: string[] = [];
  app.store.subscribe((state) => rendered.push(`${state.ui.route.name}:${state.findings[app.findingId].title}`),
    { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'First peer wording' });
  expect(frame.pending.size).toBe(1);
  app.store.ui({ route: { name: 'finding', dealId: app.dealId, findingId: app.findingId } });
  expect(rendered).toEqual(['finding:First peer wording']);
  expect(frame.pending.size).toBe(0);
  expect(frame.cancel).toHaveBeenCalledTimes(1);
  await change(app, 'finding', app.findingId, { title: 'Second peer wording' });
  frame.flush();
  expect(rendered).toEqual(['finding:First peer wording', 'finding:Second peer wording']);
});

it('checks the current route after a held peer read, rather than the route where it began', async () => {
  const app = await list();
  const frame = frames();
  const read = app.store.services.repo.get.bind(app.store.services.repo);
  const gate = readGate();
  vi.spyOn(app.store.services.repo, 'get').mockImplementation(async (kind, id) => {
    const result = await read(kind, id);
    if (kind === 'finding' && id === app.findingId) {
      gate.start();
      await gate.held;
    }
    return result;
  });
  const rendered = vi.fn();
  app.store.subscribe(rendered, { peerFrame: true });
  const arrival = change(app, 'finding', app.findingId, { title: 'Arrived after navigation' });
  await gate.started;
  app.store.ui({ route: { name: 'finding', dealId: app.dealId, findingId: app.findingId } });
  rendered.mockClear();
  gate.release();
  await arrival;
  expect(rendered).toHaveBeenCalledTimes(1);
  expect(rendered.mock.calls[0][0].findings[app.findingId].title).toBe('Arrived after navigation');
  expect(frame.request).not.toHaveBeenCalled();
});

it('flushes a local finding save immediately and cancels the pending peer render', async () => {
  const app = await list();
  const frame = frames();
  const rendered: string[] = [];
  app.store.subscribe((state) => rendered.push(state.findings[app.findingId].title), { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'Peer wording' });
  expect(frame.pending.size).toBe(1);
  expect((await app.store.dispatch(EditFinding, {
    dealId: app.dealId, findingId: app.findingId, title: 'A newer local title', workstream: 'Legal',
    body: ['Original detail'],
  })).ok).toBe(true);
  expect(app.store.get().findings[app.findingId].title).toBe('A newer local title');
  expect(rendered.at(-1)).toBe('A newer local title');
  expect(frame.pending.size).toBe(0);
  expect(frame.cancel).toHaveBeenCalledTimes(1);
  const before = rendered.length;
  frame.flush();
  expect(rendered).toHaveLength(before);
});

it('keeps a local finding deletion and latest tombstone while a peer frame was pending', async () => {
  const app = await list();
  const frame = frames();
  const rendered: (string | null)[] = [];
  app.store.subscribe((state) => rendered.push(state.findings[app.findingId]?.title ?? null), { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'Keep this peer wording in Deleted' });
  expect(frame.pending.size).toBe(1);
  expect((await app.store.dispatch(DeleteFinding, {
    dealId: app.dealId, findingId: app.findingId,
  })).ok).toBe(true);
  expect(app.store.get().findings[app.findingId]).toBeUndefined();
  expect(app.store.get().tombstones[app.findingId].snapshot).toMatchObject({
    title: 'Keep this peer wording in Deleted',
  });
  expect(rendered.at(-1)).toBeNull();
  expect(frame.pending.size).toBe(0);
  frame.flush();
  expect(app.store.get().findings[app.findingId]).toBeUndefined();
  expect(rendered.at(-1)).toBeNull();
});

it('cancels the last unsubscribed view without notifying it or reusing its queued frame', async () => {
  const app = await list();
  const frame = frames();
  const oldView = vi.fn();
  const stop = app.store.subscribe(oldView, { peerFrame: true });
  await change(app, 'finding', app.findingId, { title: 'First arrival' });
  expect(frame.pending.size).toBe(1);
  stop();
  expect(frame.pending.size).toBe(0);
  expect(frame.cancel).toHaveBeenCalledTimes(1);
  const nextView = vi.fn();
  app.store.subscribe(nextView, { peerFrame: true });
  frame.flush();
  expect(oldView).not.toHaveBeenCalled();
  expect(nextView).not.toHaveBeenCalled();
  await change(app, 'finding', app.findingId, { title: 'Second arrival' });
  frame.flush();
  expect(oldView).not.toHaveBeenCalled();
  expect(nextView).toHaveBeenCalledTimes(1);
  expect(nextView.mock.calls[0][0].findings[app.findingId].title).toBe('Second arrival');
});

it('needs no animation-frame globals for ordinary non-UI Stores on the Findings list', async () => {
  const app = await list();
  vi.stubGlobal('requestAnimationFrame', undefined);
  vi.stubGlobal('cancelAnimationFrame', undefined);
  const observed: string[] = [];
  app.store.subscribe((state) => observed.push(state.findings[app.findingId].title));
  await change(app, 'finding', app.findingId, { title: 'Available in Node too' });
  expect(observed).toEqual(['Available in Node too']);
  expect(app.store.get().findings[app.findingId].title).toBe('Available in Node too');
});

it('shows the latest revision in a burst and keeps questions whose peer reads fail', async () => {
  const app = await list();
  const { store, dealId, findingId, questionId } = app;
  const repo = app.backend.repo as LogRepository;
  expect((await store.dispatch(CreateQuestion, { dealId, text: 'Another question' })).ok).toBe(true);
  const otherId = Object.keys(store.get().questions).find((id) => id !== questionId)!;
  store.ui({ route: { name: 'finding', dealId, findingId } });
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
  store.subscribe((state) => titles.push(state.findings[findingId].title), { peerFrame: true });
  repo.announce('question', questionId);
  repo.announce('finding', findingId);
  repo.announce('question', otherId);
  repo.announce('finding', findingId);
  await expect.poll(() => titles.at(-1)).toBe('Latest revision');
  expect(store.get().findings[findingId].rev).toBe(finding.rev + 2);
  expect(store.get().questions[questionId].text).toBe('Original question');
  expect(store.get().questions[otherId].text).toBe('Another question');
  expect(reads.mock.calls.filter(([kind, id]) => kind === 'finding' && id === findingId)).toHaveLength(1);
});

it('publishes successive peer batches in order and keeps state changed while a read was pending', async () => {
  const { store, dealId, findingId, backend } = await list();
  store.ui({ route: { name: 'finding', dealId, findingId } });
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
  const stop = store.subscribe((state) => observed.push(state.findings[findingId].title), { peerFrame: true });
  try {
    expect((await save('Second batch', finding.rev + 1)).ok).toBe(true);
    repo.announce('finding', findingId);
    store.ui({ route: { name: 'deal', dealId } });
    store.ui({ route: { name: 'finding', dealId, findingId } });
    const latestUi = store.get().ui;
    observed.length = 0;
    gate.release();
    await expect.poll(() => store.get().findings[findingId].title).toBe('Second batch');
    expect(observed).toEqual(['First batch', 'Second batch']);
    expect(store.get().ui).toBe(latestUi);
  } finally {
    gate.release();
    stop();
  }
});

it('keeps a saved edit and rereads the finding whose older peer read was held', async () => {
  const { store, dealId, findingId, backend } = await list();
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
  const { store, backend, dealId, findingId } = await list();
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
