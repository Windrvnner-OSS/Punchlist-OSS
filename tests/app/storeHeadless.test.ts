// @vitest-environment node
// The Store runs with no window: what it told the browser directly (the address, a connected event, a frame) it now
// says to whoever subscribed (#1240).
import { describe, it, expect, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { movedHash } from '../../src/app/recovered';
import { convKey } from '../../src/app/conversationScope';
import type { Message } from '../../src/app/state';
import { localConversations } from '../../src/app/threads';
import { val } from '../backend/reviewKit';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail } from '../../src/domain/result';
import { Mem, memRepo, disk } from '../adapters/memRepo';

const clock = { now: () => '2026-11-19T10:00:00.000Z' };
let sequence = 0;
const ids = { next: (kind: string) => `${kind}_01HZZZZZZZZZZZZZZZZ${String(sequence++).padStart(7, '0')}` };
const fsStub = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };

describe('a Store with no browser globals', () => {
  it('a copy taken after a deleted deal moves the selected question and tells onNavigate the new address', async () => {
    const app = recoveryApp();
    const dealId = await recoveryDeal(app);
    await app.store.dispatch(CreateDeal, { name: 'Copy', folders: [] });
    const copyId = Object.keys(app.store.get().deals).find((id) => id !== dealId)!;
    const question = 'q_01HZZZZZZZZZZZZZZZZ0000001';
    const copyQuestion = 'q_01HZZZZZZZZZZZZZZZZ0000002';
    app.store.ui({ route: { name: 'qa', dealId }, selectedQuestion: question });
    const told: string[] = [];
    app.store.onNavigate((hash) => told.push(hash));
    await app.store.tookCopy(dealId, copyId, { [dealId]: copyId, [question]: copyQuestion });
    expect(app.store.get().ui.selectedQuestion).toBe(copyQuestion);
    expect(told).toEqual([movedHash(`qa-${dealId}`, { [dealId]: copyId })]);
  });

  it('the network probe coming back tells onConnected once', async () => {
    let down = true;
    const options: MockOptions = { latency: [0, 0], unreachable: () => down };
    const repo = memRepo(clock.now, disk());
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    });
    await store.boot();
    expect(store.get().net.down).toBe(true);
    let connected = 0;
    store.onConnected(() => { connected++; });
    down = false;
    await store.probeOnce();
    await store.probeOnce();
    expect(store.get().net.down).toBe(false);
    expect(connected).toBe(1);
  });

  it('recovers missing suggestion facts when the copied conversation is already saved, once', async () => {
    const app = recoveryApp();
    const dealId = await recoveryDeal(app);
    const { store } = app;
    val(await store.dispatch(CreateDeal, { name: 'Copy', folders: [] }));
    const copyId = Object.keys(store.get().deals).find((id) => id !== dealId)!;
    const key = convKey({ kind: 'deal', dealId, conv: 'c0001' });
    const copyKey = convKey({ kind: 'deal', dealId: copyId, conv: 'c0001' });
    const prompt: Message = { id: 'prompt', role: 'me', state: 'done', text: 'What arrived?', at: clock.now() };
    const answer: Message = { id: 'answer', role: 'ai', state: 'done', text: 'Signed.', at: clock.now() };
    const thread = [prompt, answer];
    const port = localConversations(store.services.local);
    const pair = { answer: answer.id, question: 'original', text: 'Was it signed?' };
    const verdict = { verdict: 'yes', why: 'It was signed.' } as const;
    val(await port.save(key, thread));
    val(await port.save(copyKey, thread));
    val(await port.saveSuggested(key, { ...pair, proposed: true, order: 0 }));
    val(await port.saveSuggested(key, { ...pair, verdict }));
    val(await port.saveSuggested(key, { ...pair, putAway: true }));
    store.dispose();
    const reopened = new Store({ ...store.services, conversations: port });
    await reopened.boot();
    try {
      val(await reopened.conversationsRestored());
      expect(reopened.get().threads[copyKey]).toEqual(thread);
      expect(val(await port.loadSuggested())[copyKey]).toBeUndefined();
      const save = vi.spyOn(port, 'save');
      const suggest = vi.spyOn(port, 'saveSuggested');
      const moved = { [dealId]: copyId, original: 'copied' };
      await reopened.tookCopy(dealId, copyId, moved);
      expect(val(await port.loadSuggested())[copyKey]).toEqual([
        { ...pair, question: 'copied', proposed: true, order: 0, verdict, putAway: true },
      ]);
      expect(suggest).toHaveBeenCalledTimes(3);
      await reopened.tookCopy(dealId, copyId, moved);
      expect(suggest).toHaveBeenCalledTimes(3);
      expect(save).not.toHaveBeenCalled();

      const newerPair = { ...pair, question: 'copied', text: 'Has the revised agreement been signed?' };
      const newerVerdict = { verdict: 'no', why: 'Only the original agreement was signed.' } as const;
      val(await port.saveSuggested(copyKey, { ...newerPair, proposed: true, order: 1 }));
      val(await port.saveSuggested(copyKey, { ...newerPair, verdict: newerVerdict }));
      val(await reopened.loadConversations());
      suggest.mockClear();
      await reopened.tookCopy(dealId, copyId, moved);
      expect(suggest).not.toHaveBeenCalled();
      expect(val(await port.loadSuggested())[copyKey]).toEqual([
        { ...newerPair, proposed: true, order: 1, verdict: newerVerdict, putAway: true },
      ]);
    } finally {
      reopened.dispose();
    }
  });

  const peerArrivals = ['visible', 'synced later', 'after a local refusal'];
  it.each(peerArrivals)('preserves a peer verdict written during recovery (%s)', async (visibility) => {
    const app = recoveryApp();
    const dealId = await recoveryDeal(app);
    const { store } = app;
    val(await store.dispatch(CreateDeal, { name: 'Copy', folders: [] }));
    const copyId = Object.keys(store.get().deals).find((id) => id !== dealId)!;
    const key = convKey({ kind: 'deal', dealId });
    const copyKey = convKey({ kind: 'deal', dealId: copyId });
    const shared = new Mem();
    const pc = (installId: string, time: string) => conversationLog({
      shared, local: new Mem(), installId, user: () => 'reader', clock: () => time,
    });
    const port = pc('office', '2026-11-19T12:00:00.000Z');
    const peer = pc('home', '2026-11-19T11:00:00.000Z');
    const pair = { answer: 'answer', question: 'original', text: 'Was it signed?' };
    const copyPair = { ...pair, question: 'copied' };
    const verdict = { verdict: 'no', why: 'The newer agreement was not signed.' } as const;
    val(await port.save(key, [{ id: pair.answer, role: 'ai', state: 'done', text: 'Signed.', at: clock.now() }]));
    val(await port.saveSuggested(key, { ...pair, proposed: true, order: 0 }));
    val(await port.saveSuggested(key, { ...pair, verdict: { verdict: 'yes', why: 'It was signed.' } }));
    const save = port.saveSuggested.bind(port);
    const list = shared.list.bind(shared);
    const sharedFiles = vi.spyOn(shared, 'list');
    if (visibility !== 'visible') {
      sharedFiles.mockImplementation(() => list().filter((file) => !file.startsWith('talk-home-')));
    }
    const recovering = new Store({ ...store.services, conversations: {
      ...port,
      async saveSuggested(...args) {
        if (visibility === 'after a local refusal' && args[0] === copyKey && args[1].verdict) {
          return fail({ kind: 'failed', reason: 'diskFull', message: 'Local copy could not be saved' });
        }
        const result = await save(...args);
        if (args[0] === copyKey && args[1].proposed) val(await peer.saveSuggested(copyKey, { ...copyPair, verdict }));
        return result;
      },
    } });
    try {
      await recovering.boot();
      val(await recovering.conversationsRestored());
      expect(recovering.get().suggested[copyKey]).toBeUndefined();
      await recovering.tookCopy(dealId, copyId, { [dealId]: copyId, original: copyPair.question });
      sharedFiles.mockRestore();
      if (visibility !== 'visible') val(await recovering.loadConversations());
      const expected = [{ ...copyPair, proposed: true, order: 0, verdict }];
      expect(val(await port.loadSuggested())[copyKey]).toEqual(expected);
      expect(recovering.get().suggested[copyKey]).toEqual(expected);
    } finally {
      sharedFiles.mockRestore();
      recovering.dispose();
      store.dispose();
    }
  });

  it('two peer changes in one tick render the listeners once, on the scheduler the shell gave', async () => {
    const options = { latency: [0, 0] as [number, number] };
    const repo = memRepo(clock.now, disk());
    const frames: Array<() => void> = [];
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    }, undefined, {
      schedule: (fn) => {
        frames.push(fn);
        return () => {};
      },
    });
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Peer', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' });
    const finding = Object.values(store.get().findings)[0];
    store.ui({ route: { name: 'deal', dealId } });
    let rendered = 0;
    store.subscribe(() => { rendered++; }, { peerFrame: true });
    const who = { by: 'sroe', from: 'PC B', at: '2026-11-10T17:42:00.000Z' };
    repo.peer.edit('finding', finding.id, { ...finding, title: 'One' }, who);
    repo.peer.edit('finding', finding.id, { ...finding, title: 'Two' }, who);
    await repo.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(frames).toHaveLength(1);
    rendered = 0;
    frames[0]();
    expect(rendered).toBe(1);
  });
});
