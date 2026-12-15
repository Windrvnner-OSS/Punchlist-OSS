// Read-only while nobody is signed in to Intelligence (decisions: "Intelligence sign-in"): the store watches
// the sign-in, refuses new changes while signed out (the app's own record keeping goes on), and loads the session again
// once someone signs in after the app opened signed out.
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { PROVIDER } from '../../src/control';
import { chained } from '../../src/domain/errors';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { SignIn } from '../../src/app/actions/signIn';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok } from '../../src/domain/result';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { nodeSession } from '../../src/backend/session';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StandInService } from '../../src/backend/service';
import type { AiSignIn, Session } from '../../src/ports';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function signIn(start: boolean) {
  const st = { signedIn: start, revision: 1 };
  const s: AiSignIn = {
    status: async () => ok({ signedIn: st.signedIn, waiting: false, sso: true, apiKey: true, revision: st.revision }),
    signIn: async () => ok(undefined),
    paste: async () => ok(undefined),
  };
  return { s, st };
}
/** A session with no models at first, whose later loads each wait until `release()` is called. */
function heldSession() {
  const base = mockSession({ latency: [0, 0] });
  let calls = 0;
  let release = () => {};
  const session: Session = {
    ...base,
    async load() {
      const first = calls++ === 0;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const loaded = await base.load();
      if (first) return loaded.ok ? { ...loaded, value: { ...loaded.value, models: [], defaultModel: '' } } : loaded;
      await gate;
      return loaded;
    },
  };
  return { session, release: () => release() };
}
const drafted: string[] = [];   // the questions the model was asked to draft, by id
function makeStore(signin: AiSignIn, session?: Session, draftMs = 0) {
  const opts = { latency: [0, 0] as [number, number] };
  const ai = { ...mockAi(opts), draft: async (i: { questionId: string }) => { drafted.push(i.questionId); await tick(draftMs); return ok({ status: 'found' as const, text: 'Provided in the data room, folder 2.2.', sources: [] }); } };
  return new Store({
    repo: memRepo(clock.now, disk()),
    ai,
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: session ?? mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
    signin,
  });
}

describe('read-only while nobody is signed in', () => {
  it('a new change is refused with the reason; the app\'s own record keeping goes on; signed in again, changes go through', async () => {
    const si = signIn(true); const store = makeStore(si.s); await store.boot();
    const stop = store.watchSignIn(10); await tick(20);
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    const dealId = Object.values(store.get().deals)[0].id;
    expect(store.readOnly()).toBeNull();
    si.st.signedIn = false; await tick(30);
    expect(store.get().signin?.out).toBe(true);
    expect(store.readOnly()).toBe(`Sign in to ${PROVIDER} to make changes`);
    const no = await store.dispatch(CreateQuestion, { dealId, text: 'Is the lease assignable?' }, { quiet: true });
    expect(no.ok).toBe(false); if (!no.ok) expect(no.error.message).toBe(`Sign in to ${PROVIDER} to make changes`);
    expect(Object.values(store.get().questions).length).toBe(0);
    const keeping = await store.dispatch(RecordIndexingProgress, { dealId, folders: [], log: ['Indexed'], done: true }, { quiet: true });
    expectOk(keeping);
    si.st.signedIn = true; await tick(30);
    expect(store.readOnly()).toBeNull();
    expectOk(await store.dispatch(CreateQuestion, { dealId, text: 'Is the lease assignable?' }, { quiet: true }));
    stop();
  });
  it('a key pasted through SignIn returns once the session has loaded: the next command is not read-only', async () => {
    const si = signIn(false);
    si.s.paste = async () => { si.st.signedIn = true; si.st.revision++; return ok(undefined); };
    const held = heldSession();
    const store = makeStore(si.s, held.session); await store.boot();
    const stop = store.watchSignIn(60_000); await tick(20);
    expect(store.readOnly()).not.toBeNull();
    const signing = SignIn.run(store, { key: 'sk-test' });
    await tick(20); held.release();
    expectOk(await signing);
    expect(store.readOnly()).toBeNull();
    expect(store.get().models.length).toBeGreaterThan(0);
    stop();
  });
  /** an app opened with a saved sign-in whose session load is held until `release()` */
  async function loadingStore() {
    const held = heldSession();
    const store = makeStore(signIn(true).s, held.session);
    await store.boot();
    const stop = store.watchSignIn(60_000);
    await tick(20);
    return { store, held, stop };
  }
  const newDeal = { name: 'CreateDeal', input: { name: 'Proseware', folders: [] } };

  it('a command that comes while a signed-in session is still loading waits for it', async () => {
    const { store, held, stop } = await loadingStore();
    expect(store.readOnly()).not.toBeNull();
    const creating = store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    await tick(20);
    held.release();
    expectOk(await creating);
    expect(store.readOnly()).toBeNull();
    stop();
  });
  it('the public catalog also waits for a saved session\'s load', async () => {
    const { store, held, stop } = await loadingStore();
    const catalog = createCatalogSession(store);
    const creating = catalog.dispatch(newDeal);
    let settled = false;
    void creating.then(() => { settled = true; });
    await tick(20);
    expect(settled).toBe(false);
    held.release();
    expectOk(await creating);
    catalog.dispose();
    stop();
  });
  it('local record keeping does not wait for the session load, by name or as trusted host work', async () => {
    const { store, held, stop } = await loadingStore();
    const progress = { dealId: 'missing', folders: [], log: [], done: true };
    const byName = store.dispatch(RecordIndexingProgress, progress, { quiet: true });
    const trusted = store.dispatch(RecordIndexingProgress, progress, { quiet: true, system: true });
    const early = await Promise.race([
      Promise.all([byName, trusted]).then(() => 'done'),
      tick(50).then(() => 'waiting'),
    ]);
    expect(early).toBe('done');
    held.release();
    stop();
  });
  it('a request whose connection closed during the wait does not run', async () => {
    const { store, held, stop } = await loadingStore();
    const made = await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true, system: true });
    expectOk(made);
    const dealId = Object.values(store.get().deals)[0].id;
    const catalog = createCatalogSession(store);
    const connection = new AbortController();
    const question = { name: 'CreateQuestion', input: { dealId, text: 'Is the lease assignable?' } };
    const asking = catalog.dispatch(question, undefined, connection.signal);
    await tick(20);
    connection.abort();
    held.release();
    await asking;
    expect(Object.keys(store.get().questions)).toHaveLength(0);
    catalog.dispose();
    stop();
  });
  it('a session load that waited for a renewal needing approval opens read-only', async () => {
    let signed = true;
    const service = new StandInService();
    service.models = async () => {
      signed = false;
      throw new Error('Waiting for someone to sign in');
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-ro-'));
    try {
      const clock = () => '2026-11-17T09:00:00.000Z';
      const session = nodeSession({ service, local: nodeFolder(dir), clock, signedInNow: () => signed });
      const loaded = await session.load();
      expect(loaded.ok && loaded.value).toMatchObject({ models: [], defaultModel: '' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('without a sign-in service nothing is ever read-only', async () => {
    const opts = { latency: [0, 0] as [number, number] };
    const store = new Store({
      repo: memRepo(clock.now, disk()),
      ai: mockAi(opts),
      docs: mockDocuments(opts),
      fs: {},
      sheets: csvCodec,
      session: mockSession(opts),
      local: new MemoryLocal(),
      clock,
      ids,
    });
    await store.boot(); store.watchSignIn(10); await tick(20);
    expect(store.readOnly()).toBeNull(); expect(store.get().signin).toBeUndefined();
  });
  it('a start with nobody signed in does not wait: it opens as the person last seen here, and loads the models once someone signs in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-ro-'));
    try {
      const local = nodeFolder(dir); let signed = true; let asked = 0;
      const svc = new StandInService(); const models = svc.models.bind(svc); svc.models = async () => { asked++; return models(); };
      const sess = nodeSession({ service: svc, local, clock: () => '2026-11-17T09:00:00.000Z', signedInNow: () => signed });
      // signed in: the name is kept for later
      const first = await sess.load();
      expect(first.ok && first.value.user.name).toBe('adoe');
      signed = false; asked = 0;
      const again = nodeSession({ service: svc, local, clock: () => '2026-11-17T10:00:00.000Z', signedInNow: () => signed, signedIn: () => 'pc-user' });
      const out = await again.load();
      expect(out.ok && out.value).toMatchObject({
        user: { name: 'adoe', initials: 'A' },
        models: [],
        defaultModel: '',
      });
      expect(asked).toBe(0);
      // in the store: read-only at once, then the models come in after sign-in
      const si = signIn(false); const store = makeStore(si.s, again); await store.boot();
      expect(store.get().boot.stage).toBe('ready'); expect(store.get().models).toEqual([]);
      const stop = store.watchSignIn(10); await tick(20); expect(store.readOnly()).not.toBeNull();
      signed = true; si.st.signedIn = true; await tick(40);
      expect(store.get().models.map((m) => m.name)).toEqual(['Fast', 'Standard', 'Thorough']); expect(store.get().model).toBe('standard');
      stop();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('Retry on an interrupted change while signed out keeps it, to be retried after sign-in', async () => {
    const si = signIn(true); const store = makeStore(si.s); await store.boot();
    const stop = store.watchSignIn(10); await tick(20);
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    const dealId = Object.values(store.get().deals)[0].id;
    const s = store.get(); const base = Object.values(s.ops)[0];
    const op = {
      ...base, id: ids.next('op'), command: 'CreateQuestion',
      input: { dealId, text: 'Is the lease assignable?' }, state: 'interrupted' as const,
    };
    // Retry reads its durable entry before replacing it; a memory-only action cannot survive a restart.
    expectOk(await store.services.repo.transaction({ writes: [
      { kind: 'op', id: op.id, data: op, expectedRev: null },
    ] }));
    (store as unknown as { set: (x: unknown) => void }).set({ ...s, ops: { ...s.ops, [op.id]: op } });
    si.st.signedIn = false; await tick(30);
    const r = await store.retryOp(op.id);
    expect(r?.ok).toBe(false); expect(store.get().ops[op.id].state).toBe('interrupted');
    si.st.signedIn = true; await tick(30);
    const retried = await store.retryOp(op.id);
    expect(retried, 'retry should return a result').toBeDefined();
    expectOk(retried!);
    expect(Object.values(store.get().questions).map((q) => q.text)).toEqual(['Is the lease assignable?']);
    stop();
  });
  it('a sign-in reload that waits does not hold up read-only: signed out meanwhile, the app turns read-only', async () => {
    const si = signIn(false);
    const held = heldSession();
    const store = makeStore(si.s, held.session);
    await store.boot();
    const stop = store.watchSignIn(10);
    await tick(20);
    expect(store.readOnly()).not.toBeNull();
    si.st.signedIn = true;
    await tick(30);
    expect(store.readOnly()).not.toBeNull();     // the reload is waiting on the service
    si.st.signedIn = false;
    await tick(30);
    expect(store.readOnly()).not.toBeNull();
    held.release();
    await tick(10);
    stop();
  });
  it('settling a sign-in while a look is under way waits for that look and the reload it starts', async () => {
    const si = signIn(false);
    const store = makeStore(si.s);
    await store.boot();
    const stop = store.watchSignIn(10);
    await tick(20);
    si.st.signedIn = true;
    // called in the middle of the watcher's own look, as a sign-in that lands between two looks is
    await Promise.all([tick(10), store.settleSignIn()]);
    expect(store.readOnly()).toBeNull();
    stop();
  });
  it('settling a sign-in whose session does not load says the app is still read-only', async () => {
    const si = signIn(false);
    const failing: Session = {
      ...mockSession(),
      load: async () => fail({ kind: 'unreachable', message: 'The service is down' }),
    };
    const store = makeStore(si.s, failing);
    await store.boot();
    si.st.signedIn = true;
    expect(await store.settleSignIn()).not.toBeNull();
  });
  it('after a sign-in the app stays read-only until the session reload has finished', async () => {
    const si = signIn(false);
    const held = heldSession();
    const store = makeStore(si.s, held.session);
    await store.boot();
    const stop = store.watchSignIn(10);
    await tick(20);
    si.st.signedIn = true;
    si.st.revision++;
    await tick(30);
    expect(store.readOnly()).not.toBeNull();
    expect(store.get().models).toEqual([]);
    const refused = await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    expect(refused.ok).toBe(false);
    held.release();
    await tick(30);
    expect(store.readOnly()).toBeNull();
    expect(store.get().models.length).toBeGreaterThan(0);
    const accepted = await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    expectOk(accepted);
    stop();
  });
  it('a newer key accepted during a held reload keeps the app read-only until that key has loaded', async () => {
    const si = signIn(false);
    const held = heldSession();
    const store = makeStore(si.s, held.session);
    await store.boot();
    const stop = store.watchSignIn(10);
    await tick(20);
    si.st.signedIn = true;
    si.st.revision = 2;
    await tick(30);
    si.st.revision = 3;
    await tick(30);
    held.release();                             // the reload for revision 2 ends, before the next look
    await tick(1);
    expect(store.readOnly()).not.toBeNull();    // revision 3 has not loaded yet
    held.release();
    await tick(30);
    expect(store.readOnly()).toBeNull();
    stop();
  });
  it('a replaced key (a new sign-in revision while signed in) loads the session again', async () => {
    const si = signIn(true);
    const base = mockSession({ latency: [0, 0] });
    let calls = 0;
    const session: Session = {
      ...base,
      load: async () => {
        calls++;
        const r = await base.load();
        if (!r.ok || calls < 2) return r;
        return { ...r, value: { ...r.value, user: { ...r.value.user, name: 'second' } } };
      },
    };
    const store = makeStore(si.s, session);
    await store.boot();
    const stop = store.watchSignIn(10);
    await tick(30);
    const before = calls;
    expect(store.get().user?.name).not.toBe('second');
    si.st.revision++;
    await tick(40);
    expect(calls).toBeGreaterThan(before);
    expect(store.get().user?.name).toBe('second');
    expect(store.readOnly()).toBeNull();
    stop();
  });
  it('Draft all on a big deal waits while signed out and carries on after sign-in: nothing is counted as failed', async () => {
    const si = signIn(true); const store = makeStore(si.s, undefined, 15); await store.boot();
    const stop = store.watchSignIn(10); await tick(20);
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    const dealId = Object.values(store.get().deals)[0].id;
    for (let i = 1; i <= 60; i++) await store.dispatch(CreateQuestion, { dealId, text: `Provide the executed copy of contract ${i}.` }, { quiet: true });
    const run = runDraftAll(store, dealId); await tick(30);
    si.st.signedIn = false; await tick(400);
    const held = store.get().activity.batch;
    expect(held).not.toBeNull();
    expect(held!.done).toBeLessThan(60);
    si.st.signedIn = true;
    const result = await run;
    if (!result.ok) throw chained(result.error.message, result.error);
    expect(result.value.map(({ outcome }) => outcome)).toEqual(Array(60).fill('drafted'));
    stop();
  });
  it('Draft all looks at each question again after waiting for sign-in: one answered elsewhere meanwhile is left alone', async () => {
    const si = signIn(true); const store = makeStore(si.s, undefined, 15); await store.boot();
    const stop = store.watchSignIn(10); await tick(20);
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
    const dealId = Object.values(store.get().deals)[0].id;
    for (let i = 1; i <= 12; i++) await store.dispatch(CreateQuestion, { dealId, text: `Provide the executed copy of contract ${i}.` }, { quiet: true });
    si.st.signedIn = false; await tick(30);                                  // signed out before the batch starts: every worker holds a question
    drafted.length = 0; const run = runDraftAll(store, dealId); await tick(100);
    expect(drafted).toEqual([]);
    // meanwhile another PC answers every question (as its changes arrive here)
    const s = store.get(); const questions = { ...s.questions };
    for (const q of Object.values(questions)) if (q.dealId === dealId) questions[q.id] = { ...q, response: 'Provided in the data room, folder 2.2.', rev: q.rev + 1 };
    (store as unknown as { set: (x: unknown) => void }).set({ ...s, questions });
    si.st.signedIn = true;
    const result = await run;
    if (!result.ok) throw chained(result.error.message, result.error);
    expect(drafted).toEqual([]);
    expect(result.value.map(({ outcome }) => outcome)).toEqual(Array(12).fill('skipped'));
    stop();
  });
});
