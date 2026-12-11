import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// Conversations kept in the synced folder: started at the office, carried on at home; each person sees
// their own; an answer retried replaces the failed one; a line cut short, a damaged line or a lost line costs nothing.
import { runNoticeAction } from '../app/runNoticeAction';
import { describe, it, expect, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { Store } from '../../src/app/store';
import { memRepo } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { convKey, type Scope } from '../../src/app/conversations';
import { ask } from '../app/conversationFixtures';
import { CreateDeal } from '../../src/app/commands/deals';
import type { KeptMessage } from '../../src/ports';
import { Mem } from './reviewKit';
import { readSealedSave } from '../../src/backend/sealedSave';
import { composeBackend } from '../../src/backend/compose';
import { fail, resultValue } from '../../src/domain/result';
import { StandInService } from '../../src/backend/service';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

vi.setConfig(processDeadlines('testTimeout'));

let t = 0; const clock = () => new Date(Date.UTC(2026, 10, 13, 9, 0, 0, t++)).toISOString();
const msg = (id: string, role: 'me' | 'ai', text: string, at: string, state: 'done' | 'failed' = 'done'): KeptMessage => ({ id, role, text, state, at });
function frames(folder: Mem) {
  return folder.list().map((name) => readSealedSave(folder.readPublishedBytes(name)!));
}

class Refusing extends Mem {
  refuse = false;
  code = 'EACCES';
  override publishExclusiveBytes(name: string, bytes: Uint8Array) {
    if (this.refuse) throw Object.assign(new Error(this.code), { code: this.code });
    super.publishExclusiveBytes(name, bytes);
  }
}

describe('conversations in the synced folder', () => {
  it('a conversation started at the office carries on at home, and the office sees what was added', async () => {
    const shared = new Mem();
    const office = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    const home = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'ADÓE', clock });
    const at = clock();
    expect((await office.save('deal:d1:c1', [msg('m1', 'me', 'What are the three biggest issues?', at), msg('m2', 'ai', 'The lock-up ratio.', at)])).ok).toBe(true);
    const there = await home.load(); expect(there.ok && there.value['deal:d1:c1'].map((m) => m.text)).toEqual(['What are the three biggest issues?', 'The lock-up ratio.']);
    const at2 = clock();
    await home.save('deal:d1:c1', [...(there.ok ? there.value['deal:d1:c1'] : []), msg('m3', 'me', 'Which is worse?', at2), msg('m4', 'ai', 'The lock-up.', at2)]);
    const back = await office.load(); expect(back.ok && back.value['deal:d1:c1'].map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    // what was already kept is not written again
    expect(frames(shared).map(({ events }) => events.length)).toEqual([2, 2]);
  });
  it('each person sees only their own conversations', async () => {
    const shared = new Mem(); let who = 'adoe';
    const pc = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => who, clock });
    const first = msg('m1', 'me', 'adoe asks', clock()); await pc.save('deal:d1:c1', [first]);
    const kroe = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'kdoe', clock });
    await kroe.save('deal:d1:c2', [msg('k1', 'me', 'kroe asks', clock())]);
    const a = await pc.load(); expect(a.ok && Object.keys(a.value)).toEqual(['deal:d1:c1']);
    who = 'kdoe'; const k = await pc.load(); expect(k.ok && Object.keys(k.value)).toEqual(['deal:d1:c2']);
    // back to the first person: only their lines are held, so theirs are read again, and this PC's numbering carries on
    who = 'adoe';
    const b = await pc.load();
    expect(b.ok && b.value['deal:d1:c1']?.map((m) => m.text)).toEqual(['adoe asks']);
    expect(b.ok && Object.keys(b.value)).toEqual(['deal:d1:c1']);
    await pc.save('deal:d1:c1', [first, msg('m2', 'ai', 'An answer', clock())]);
    const orders = frames(shared).filter(({ scope }) => scope === 'deal:d1:c1')
      .flatMap(({ events }) => events.map(({ order }) => order));
    expect(orders).toEqual([1, 2]);
  });
  it('replaces only the failed event named by the retried answer', async () => {
    const shared = new Mem();
    const open = () => conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    const log = open();
    const at = clock();
    const failed = msg('m2', 'ai', '', at, 'failed');
    await log.save('all:c1', [msg('m1', 'me', 'Q', at), failed]);
    const [question, reply] = resultValue(await log.load())['all:c1'];
    await log.save('all:c1', [question, { ...reply, text: 'Now answered', state: 'done' }]);
    expect(resultValue(await open().load())['all:c1'].map(({ text }) => text)).toEqual(['Q', 'Now answered']);
  });

  it('commits an explicit pending replacement once and skips unchanged snapshot writes', async () => {
    const log = conversationLog({ shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'reader' });
    const key = 'all:c1';
    const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: clock() };
    resultValue(await log.save(key, [pending]));
    const original = log.savedEvent(pending)!;
    const retry = { ...pending, replaces: original };
    resultValue(await log.save(key, [retry]));
    const active = log.savedEvent(retry);
    expect(active).toBeDefined();
    expect(active).not.toEqual(original);

    resultValue(await log.save(key, [retry]));
    resultValue(await log.save(key, resultValue(await log.load())[key]));
    expect(resultValue(await log.history(key))).toMatchObject([
      { event: original, supersededBy: [active] },
      { event: active, supersededBy: [] },
    ]);
    log.close();
  });

  it('keeps a failed reply that stopped before producing any text', async () => {
    const log = conversationLog({ shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'reader' });
    const key = 'all:c1';
    const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: clock() };
    resultValue(await log.save(key, [pending]));
    const predecessor = log.savedEvent(pending)!;
    const stopped = { ...pending, state: 'failed' as const, replaces: predecessor };
    resultValue(await log.save(key, [stopped]));

    expect(resultValue(await log.load())[key]).toMatchObject([{ state: 'failed', text: '' }]);
    expect(resultValue(await log.history(key))[0].supersededBy).toEqual([log.savedEvent(stopped)]);
    log.close();
  });

  it('a local refusal keeps nothing and leaves the next order available', async () => {
    const shared = new Mem();
    const local = new Refusing();
    const log = conversationLog({ shared, local, binding: 'fixture', user: () => 'adoe', clock });
    local.refuse = true;
    const message = msg('m1', 'me', 'Q', clock());
    expect(await log.save('all:c1', [message])).toMatchObject({ ok: false });
    expect(local.list()).toEqual([]);
    expect(shared.list()).toEqual([]);
    local.refuse = false;
    expect((await log.save('all:c1', [message])).ok).toBe(true);
    expect(frames(shared).flatMap(({ events }) => events.map(({ order }) => order))).toEqual([1]);
  });
  it('a shared folder that cannot be read costs nothing of what this PC kept: its conversations still load', async () => {
    const shared = new Mem(), local = new Mem(); const at = clock();
    await conversationLog({ shared, local, binding: 'fixture', user: () => 'adoe', clock }).save('all:c1', [
      msg('m1', 'me', 'Q', at),
      msg('m2', 'ai', 'A', at),
    ]);
    shared.list = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    // the next start, with the folder out of reach
    const r = await conversationLog({ shared, local, binding: 'fixture', user: () => 'adoe', clock }).load();
    expect(r.ok && r.value['all:c1'].map((m) => m.text)).toEqual(['Q', 'A']);
  });

  it('does not reread a fresh shared segment for every message in a large save', async () => {
    const shared = Object.assign(new Mem(), { modifiedAt: () => 7 });
    const read = vi.spyOn(shared, 'read');
    const log = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'account', clock });
    const at = clock();
    const messages = Array.from({ length: 2000 }, (_, index) =>
      msg(`m${index}`, 'me', `Does clause ${index} survive a change of control?`, at));
    expect((await log.save('all:c1', messages)).ok).toBe(true);
    expect(frames(shared)[0].events).toHaveLength(2000);
    expect(read.mock.calls.length).toBeLessThan(10);
  });


  it('the app: asked at the office, the conversation is on the home PC when it starts, and carries on there', async () => {
    // each PC is an install of its own, on one shared folder for the records and one for the conversations
    const shared = new Mem(); const records = new Mem(); const opts = { latency: [0, 0] as [number, number] }; let n = 0;
    const app = (_pc: string) => {
      const repo = memRepo(clock, { shared: records });
      return new Store(
        {
          repo,
          ai: mockAi(opts, repo),
          docs: mockDocuments(opts),
          fs: {},
          sheets: csvCodec,
          session: mockSession(opts),
          local: new MemoryLocal(),
          conversations: conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe', clock }),
          clock: { now: clock },
          ids: { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(n++).padStart(7, '0')}` },
        }
      );
    };
    const office = app('office'); await office.boot(); await office.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const dealId = Object.keys(office.get().deals)[0]; const scope: Scope = { kind: 'deal', dealId, conv: 'c0000office' };
    await ask(office, scope, 'What are the three biggest issues?'); await new Promise((r) => setTimeout(r, 20));
    const home = app('home'); await home.boot(); await new Promise((r) => setTimeout(r, 20));
    expect(home.get().threads[convKey(scope)]?.map((m) => m.role)).toEqual(['me', 'ai']);
    await ask(home, scope, 'Which is the worst?'); await new Promise((r) => setTimeout(r, 20));
    await office.loadConversations();
    expect(office.get().threads[convKey(scope)].map((m) => m.text.slice(0, 20))[2]).toBe('Which is the worst?');
  });

  it.each(['rejected', 'failed result'])('reports a %s deal read through the document service', async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unread-deal-folders-'));
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
      label: 'This PC', user: () => 'adoe', service: new StandInService(),
    });
    try {
      const room = path.join(root, 'Room');
      fs.mkdirSync(room);
      fs.writeFileSync(path.join(room, 'Term sheet.txt'), 'The credit terms are agreed.');
      const folders = [{ path: room, label: 'Room', files: 1, size: '', indexed: 0, reviewed: 0 }];
      await backend.repo.transaction({
        writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Project Recovery', folders }, expectedRev: null }],
      });
      expect((await backend.docs.index('d1', folders)).ok).toBe(true);
      await backend.drain(); // the index run settles through the backend's own idle wait, not a deadline poll
      expect(await backend.docs.poll('d1')).toMatchObject({ ok: true, value: { done: true } });
      const message = 'The deal record could not be read';
      const read = vi.spyOn(backend.repo, 'get');
      if (mode === 'rejected') read.mockRejectedValue(new Error(message));
      else read.mockResolvedValue(fail({ kind: 'failed', message }));
      await expect(backend.docs.findFolders(['d1'])).resolves.toMatchObject({
        ok: false, error: { message: expect.stringContaining(message) },
      });
      await expect(backend.docs.freshen!('d1')).resolves.toMatchObject({ ok: false });
      await expect(backend.docs.placeFolders([{ dealId: 'd1', folder: room, local: root }])).resolves.toMatchObject({
        ok: false, error: { message: expect.stringContaining(message) },
      });
    } finally {
      await backend.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('conversations follow the person the model service signs in, not the Windows login', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-')); const shared = path.join(root, 'shared');
    const pc = (name: string, login: string) => composeBackend({ sharedPath: shared, localPath: path.join(root, `local-${name}`), workPath: path.join(root, `work-${name}`), label: name, user: () => login, service: new StandInService() });
    const office = pc('office', 'adoe'); const home = pc('home', 'adoe');
    try {
      await office.session.load(); await home.session.load();
      expect((await office.conversations!.save('all:c1', [msg('m1', 'me', 'Asked at the office', clock())])).ok).toBe(true);
      const there = await home.conversations!.load(); expect(there.ok && there.value['all:c1']?.map((m) => m.text)).toEqual(['Asked at the office']);
    } finally { office.close(); home.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('a conversation the shared folder refused is tried again on its own, without waiting for anything else to happen', async () => {
    const shared = new Refusing(); shared.refuse = true;
    const store = new Store(
      {
        repo: memRepo(clock),
        ai: mockAi({ latency: [0, 0] }),
        docs: mockDocuments({}),
        fs: {},
        sheets: csvCodec,
        session: mockSession({ latency: [0, 0] }),
        local: new MemoryLocal(),
        conversations: conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock }),
        clock: { now: clock },
        ids: { next: (p: string) => `${p}_${t++}` },
      } as any,
      [],
    );
    // the folder is looked at again on the store's own timer (`watch`), which puts back what this PC kept; start-up itself waits on real timeouts
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); await store.boot();
    try {
      const at = clock();
      await store.setThread('all:c1', [msg('q1', 'me', 'Q', at), msg('a1', 'ai', 'A', at)]);
      expect(shared.files.size).toBe(0);
      const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Check now');
      expect(notice?.text).toContain('Checking delivery');
      shared.refuse = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(shared.list()).toHaveLength(1);
      expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Check now')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('a message read back with its fields in another order is not written again', async () => {
    const shared = new Mem();
    const pc = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    const at = clock(); const m = { id: 'm1', role: 'me' as const, text: 'Q', sources: [], state: 'done' as const, at };
    await pc.save('all:c1', [m]);
    const [saved] = resultValue(await pc.load())['all:c1'];
    await pc.save('all:c1', [{ event: saved.event, at, state: 'done', sources: [], text: 'Q', role: 'me', id: 'm1' }]);
    expect(frames(shared)).toHaveLength(1);
  });

  it('a message this PC cannot keep at all is said to be not saved, stays on screen, and Retry keeps it once the disk has room', async () => {
    for (const code of ['ENOSPC', 'EACCES']) {
      const shared = new Mem(), local = new Refusing(); local.code = code;
      const store = new Store(
        {
          repo: memRepo(clock),
          ai: mockAi({ latency: [0, 0] }),
          docs: mockDocuments({}),
          fs: {},
          sheets: csvCodec,
          session: mockSession({ latency: [0, 0] }),
          local: new MemoryLocal(),
          conversations: conversationLog({ shared, local, binding: 'fixture', user: () => 'adoe', clock }),
          clock: { now: clock },
          ids: { next: (p: string) => `${p}_${t++}` },
        } as any,
        [],
      );
      await store.boot();
      local.refuse = true; const at = clock(); store.setThread('all:c1', [msg('q1', 'me', 'Asked with the disk full', at), msg('a1', 'ai', 'The answer.', at)]); await new Promise((r) => setTimeout(r, 5));
      const said = store.get().ui.toasts.at(-1)!;
      expect(said.text).toMatch(/^Conversation not saved/); expect(said.text).not.toMatch(/kept on this PC/); expect(said.sticky).toBe(true); expect(said.action?.label).toBe('Retry');
      expect(shared.files.size + local.files.size).toBe(0);                                            // nothing was kept anywhere
      await store.loadConversations(); expect(store.get().threads['all:c1'].map((m) => m.text)).toEqual(['Asked with the disk full', 'The answer.']);   // still on screen
      local.refuse = false;
      await runNoticeAction(store, said.action);
      const back = await conversationLog({
        shared,
        local: new Mem(),
        binding: 'fixture',
        user: () => 'adoe',
        clock,
      }).load();
      expect(back.ok && back.value['all:c1'].map((m) => m.text)).toEqual(['Asked with the disk full', 'The answer.']);
    }
  });

  it('a PC copy refused for want of room says so by the failure’s cause, never by its wording', async () => {
    const refusals = [
      [{ kind: 'failed' as const, message: 'Nicht genug Platz', reason: 'diskFull' as const }, 'the disk is full'],
      [{ kind: 'failed' as const, message: 'The disk is full' }, 'this PC’s copy can’t be written'],
    ] as const;
    for (const [refusal, why] of refusals) {
      const real = conversationLog({
        shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'adoe', clock,
      });
      const store = new Store(
        {
          repo: memRepo(clock), ai: mockAi({ latency: [0, 0] }), docs: mockDocuments({}),
          fs: {},
          sheets: csvCodec, session: mockSession({ latency: [0, 0] }), local: new MemoryLocal(),
          conversations: { ...real, load: real.load, save: async () => ({ ok: false as const, error: refusal }) },
          clock: { now: clock }, ids: { next: (p: string) => `${p}_${t++}` },
        } as any,
        [],
      );
      await store.boot();
      const at = clock();
      store.setThread('all:c1', [msg('q1', 'me', 'Asked', at), msg('a1', 'ai', 'The answer.', at)]);
      await new Promise((r) => setTimeout(r, 5));
      expect(store.get().ui.toasts.at(-1)!.text).toContain(`not saved — ${why}.`);
    }
  });

  it('an answer retried here wins over the failed copy kept earlier, and is kept once the folder is back', async () => {
    const shared = new Refusing();
    const kept = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe', clock });
    const store = new Store({
      repo: memRepo(clock),
      ai: mockAi({ latency: [0, 0] }),
      docs: mockDocuments({}),
      fs: {},
      sheets: csvCodec,
      session: mockSession({ latency: [0, 0] }),
      local: new MemoryLocal(),
      conversations: kept,
      clock: { now: clock },
      ids: { next: (p: string) => `${p}_${t++}` },
    } as any);
    await store.boot();
    const at = clock(); const q = { id: 'q1', role: 'me' as const, text: 'Q', state: 'done' as const, at };
    await store.setThread('all:c1', [q, { id: 'a1', role: 'ai', text: '', state: 'failed', at }]);
    await store.loadConversations();
    const [question, failed] = store.get().threads['all:c1'];
    shared.refuse = true;
    await store.setThread('all:c1', [question, { ...failed, text: 'The answer.', state: 'done' }]);
    await store.loadConversations(); expect(store.get().threads['all:c1'][1]).toMatchObject({ state: 'done', text: 'The answer.' });
    shared.refuse = false; await store.loadConversations(); await new Promise((r) => setTimeout(r, 5));
    const back = await conversationLog({
      shared,
      local: new Mem(),
      binding: 'fixture',
      user: () => 'jdoe',
      clock,
    }).load();
    expect(back.ok && back.value['all:c1'][1]).toMatchObject({ state: 'done', text: 'The answer.' });
  });

  it('a committed pending answer is retryable after startup and later answers stay paired', async () => {
    const shared = new Mem();
    const office = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    const at = clock(); await office.save('all:c1', [
      msg('q1', 'me', 'Asked at the office', at),
      { ...msg('a1', 'ai', '', at), state: 'pending', replyTo: 'q1' },
    ]);
    const store = new Store(
      {
        repo: memRepo(clock),
        ai: mockAi({ latency: [0, 0] }),
        docs: mockDocuments({}),
        fs: {},
        sheets: csvCodec,
        session: mockSession({ latency: [0, 0] }),
        local: new MemoryLocal(),
        conversations: conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock }),
        clock: { now: clock },
        ids: { next: (p: string) => `${p}_${t++}` },
      } as any,
      [],
    );
    await store.boot(); await new Promise((r) => setTimeout(r, 5));
    expect(store.get().threads['all:c1'].map((m) => [m.role, m.state])).toEqual([['me', 'done'], ['ai', 'failed']]);
    await store.loadConversations();
    expect(store.get().threads['all:c1'][1].state).toBe('failed');
    const later = clock();
    await store.setThread('all:c1', [msg('q2', 'me', 'Asked at home', later), msg('a2', 'ai', 'Answered.', later)]);
    await new Promise((r) => setTimeout(r, 5)); await office.load(); const there = await office.load();
    expect(there.ok && there.value['all:c1'].map((m) => m.role)).toEqual(['me', 'ai', 'me', 'ai']);
  });
  it('retries a full-disk refusal as one whole frame at deal scale (#126)', async () => {
    const shared = new Mem();
    const local = new Refusing();
    const log = conversationLog({ shared, local, binding: 'fixture', user: () => 'adoe', clock });
    const key = 'deal:d1:c1';
    const history = Array.from({ length: 300 }, (_, index) => msg(`q${index}`, 'me', `Contract ${index}`, clock()));
    expect((await log.save(key, history)).ok).toBe(true);
    const next = [
      msg('q300', 'me', 'When is revenue recognized?', clock()), msg('a300', 'ai', 'On acceptance.', clock()),
    ];
    local.refuse = true;
    expect((await log.save(key, next)).ok).toBe(false);
    expect(resultValue(await log.load())[key]).toHaveLength(300);
    local.refuse = false;
    expect((await log.save(key, next)).ok).toBe(true);
    const home = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    expect(resultValue(await home.load())[key].map(({ id }) => id)).toEqual([...history, ...next].map(({ id }) => id));
    expect(frames(shared).map(({ events }) => events.length)).toEqual([300, 2]);
  });
  it('keeps earlier saves through a failed frame and account change (#126)', async () => {
    const shared = new Mem();
    const local = new Refusing();
    let who = 'adoe';
    const log = conversationLog({ shared, local, binding: 'fixture', user: () => who, clock });
    const at = clock();
    const first = msg('m1', 'me', 'Is the earn-out capped?', at);
    expect((await log.save('deal:d1:c1', [first])).ok).toBe(true);
    shared.list = () => { throw new Error('The folder cannot be reached'); };
    local.refuse = true;
    const answer = msg('m2', 'ai', 'Yes, at 20% of the price.', at);
    expect((await log.save('deal:d1:c1', [first, answer])).ok).toBe(false);
    who = 'kdoe';                                                      // another person signs in and out again
    await log.load();
    who = 'adoe';
    const back = await log.load();
    expect(back).toMatchObject({ ok: true, value: { 'deal:d1:c1': [first] } });
  });
});

describe('a failure underneath keeps its text (#1646)', () => {
  it('says the Punchlist folder could not be read, then what was thrown', async () => {
    const local = new Mem();
    const log = conversationLog({ shared: new Mem(), local, binding: 'fixture', user: () => 'adoe', clock });
    local.list = () => { throw new Error('boom'); };
    const result = await log.load();
    const message = 'The Punchlist folder could not be read: boom';
    expect(!result.ok && result.error).toEqual({ kind: 'unreachable', message });
  });

  it('says the Punchlist folder could not be written, then what was thrown', async () => {
    const shared = new Refusing();
    const log = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'adoe', clock });
    shared.refuse = true;
    expect((await log.save('all:c1', [msg('m1', 'me', 'Q', clock())])).ok).toBe(true);
    expect(log.delivery().pending[0]?.cause).toContain('EACCES');
  });

  it('says this PC’s copy could not be written, then what was thrown', async () => {
    const local = new Refusing();
    const log = conversationLog({ shared: new Mem(), local, binding: 'fixture', user: () => 'adoe', clock });
    local.refuse = true;
    const result = await log.save('all:c1', [msg('m1', 'me', 'Q', clock())]);
    const message = 'EACCES';
    expect(!result.ok && result.error).toMatchObject({ kind: 'failed', message: expect.stringContaining(message) });
  });
});

it('replays ordinary and unfinished replies and kept model threads from a sealed frame', async () => {
  const shared = new Mem();
  const writer = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'pc', clock });
  const key = 'all:c1234';
  const at = clock();
  const ordinary = msg('ordinary', 'ai', 'An answer.', at);
  const stopped = { ...msg('stopped', 'ai', '', at), ending: 'stopped' as const };
  const kept = { ...msg('kept', 'ai', 'A kept answer.', at), thread: {
    id: 'thread-1', model: 'standard', tokens: 100, opened: [], questions: [],
  } };
  expect((await writer.save(key, [ordinary, stopped, kept])).ok).toBe(true);
  const reader = conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'pc', clock });
  expect(await reader.load()).toMatchObject({ ok: true, value: { [key]: [ordinary, stopped, kept] } });
});
