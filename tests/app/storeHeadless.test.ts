// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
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
const fsStub = {};

describe('a Store with no browser globals', () => {
  it('the network probe coming back tells onConnected once', async () => {
    let down = true;
    const options: MockOptions = { latency: [0, 0], unreachable: () => down };
    const repo = memRepo(clock.now, disk());
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    });
    await store.boot();
    expect(store.get().boot.stage).toBe('ready');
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
    const pc = (_installId: string, time: string) => conversationLog({
      shared, local: new Mem(), binding: 'fixture', user: () => 'reader', clock: () => time,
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
    const unseenPeerFiles = new Set<string>();
    const sharedFiles = vi.spyOn(shared, 'list');
    if (visibility !== 'visible') {
      sharedFiles.mockImplementation(() => list().filter((file) => !unseenPeerFiles.has(file)));
    }
    async function publishPeerVerdict() {
      const before = new Set(list());
      val(await peer.saveSuggested(copyKey, { ...copyPair, verdict }));
      for (const file of list()) if (!before.has(file)) unseenPeerFiles.add(file);
    }
    const recovering = new Store({ ...store.services, conversations: {
      ...port,
      async saveSuggested(...args) {
        if (visibility === 'after a local refusal' && args[0] === copyKey && args[1].verdict) {
          return fail({ kind: 'failed', reason: 'diskFull', message: 'Local copy could not be saved' });
        }
        const result = await save(...args);
        if (args[0] === copyKey && args[1].proposed) await publishPeerVerdict();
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
});
