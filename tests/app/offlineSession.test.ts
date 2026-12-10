import { expect, it, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { startQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { fail, ok, resultValue, signedOut } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import type { AiSignIn, Session } from '../../src/ports';
import { refuse, toAQuestion } from '../adapters/memRepo';
import { mockSession } from '../adapters/mocks';
import { gate } from '../fixtures/gate';
import { scaleQuestionText } from '../fixtures/qaScale';
import { make } from './dealKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const outage = fail<never>({ kind: 'unreachable', message: 'The service refused this key: 401 Invalid API key.' });

function setup(services: Partial<Store['services']> = {}) {
  const base = make();
  const real = mockSession({ latency: [0, 0] });
  const load = vi.fn<Session['load']>().mockResolvedValue(outage);
  const status = vi.fn<AiSignIn['status']>();
  const signin = {
    status,
    signIn: async () => ok(undefined),
    paste: async () => ok(undefined),
  };
  const signedIn = { signedIn: true, waiting: false, sso: false, apiKey: true, revision: 1 };
  status.mockImplementation(async () => ok(signedIn));
  const store = new Store({ ...base.store.services, signin, session: { ...real, load }, ...services });
  base.store.dispose();
  return { store, repo: base.repo, load, status, signedIn, real, catalog: createCatalogSession(store) };
}

it('the first sign-in look leaves local commands writable and does not reload the offline session', async () => {
  const { store, load, catalog } = setup();
  try {
    await store.boot();
    store.watchSignIn();
    expect(await store.settleSignIn()).toBeNull();
    expect(store.sessionLoadPending()).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await catalog.dispatch({ name: 'AppStatus', input: {} })).toMatchObject({
      ok: true, value: { data: {
        boot: { stage: 'ready' },
        connection: { down: true, modelWhy: 'The service refused this key: 401 Invalid API key.' },
        models: [],
      } },
    });
    resultValue(await store.dispatch(CreateDeal, { name: 'Cedar', folders: [] }));
    const [dealId] = Object.keys(store.get().deals);
    expect(await catalog.dispatch({ name: 'CreateQuestion', input: { dealId, text: 'Who holds the lease?' } }))
      .toMatchObject({ ok: true });
  } finally {
    await store.quiesce();
  }
});

it('the recurring sign-in look never reloads an offline session on its own', async () => {
  const { store, load, status } = setup();
  try {
    await store.boot();
    const stopWatch = store.watchSignIn(5);
    await vi.waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(5));
    stopWatch();
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.readOnly()).toBeNull();
  } finally {
    await store.quiesce();
  }
});

it('a real revision change goes stale and shares the session load with the probe', async () => {
  const { store, load, signedIn, real } = setup();
  const started = gate<void>();
  const release = gate<void>();
  try {
    await store.boot();
    store.watchSignIn();
    await store.settleSignIn();
    signedIn.revision++;
    load.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return real.load();
    });
    const settled = store.settleSignIn();
    await started.promise;
    expect(store.readOnly()).not.toBeNull();
    expect(store.sessionLoadPending()).toBe(false);
    await store.probeOnce();
    expect(load).toHaveBeenCalledTimes(2);
    release.resolve();
    expect(await settled).toBeNull();
    expect(store.get().net).toEqual({ down: false });
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

it('a reload scheduled before the sign-in revision was known is superseded when the watch has seen one', async () => {
  const { store, load, status, real } = setup();
  status.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Cannot read credential status' }));
  try {
    await store.boot();
    load.mockImplementation(real.load);
    // the watch saw revision 1 after the reload was scheduled with none: the reload is the old one, not the latest
    const internals = store as unknown as {
      latestRevision: number | undefined; reloadSession(revision: number | undefined): Promise<boolean>;
    };
    internals.latestRevision = 1;
    expect(await internals.reloadSession(undefined)).toBe(false);
    expect(store.get().models).toEqual([]);
  } finally {
    await store.quiesce();
  }
});

it('D1 thrown Failure keeps fields (noted superseded session)', async () => {
  const { store, load } = setup();
  const notes: ErrorNote[] = [];
  try {
    await store.boot();
    installErrorNotes((note) => notes.push(note));
    load.mockResolvedValueOnce(fail({
      kind: 'conflict', message: 'Session replaced', recordId: 'model-session-record',
      expected: 4, actual: 7, cause: 'Service (model): exact refusal',
    }));
    const internals = store as unknown as {
      latestRevision: number | undefined; reloadSession(revision: number | undefined): Promise<boolean>;
    };
    internals.latestRevision = 1;
    expect(await internals.reloadSession(undefined)).toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0].what).toBe('loading a superseded model session');
    expect(notes[0].text).toContain('model-session-record');
    expect(notes[0].text).toContain('actual: 7');
    expect(notes[0].text).toContain('Service (model): exact refusal');
  } finally {
    installErrorNotes(undefined);
    await store.quiesce();
  }
});

it('an unreadable revision at offline open leaves the first good sign-in look to load the session', async () => {
  const { store, load, status, real } = setup();
  status.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Cannot read credential status' }));
  try {
    await store.boot();
    expect(store.get().boot.stage).toBe('ready');
    expect(store.sessionLoadPending()).toBe(false);
    load.mockImplementation(real.load);
    expect(await store.settleSignIn()).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
    expect(store.get().models.length).toBeGreaterThan(0);
  } finally {
    await store.quiesce();
  }
});

it('an empty successful probe stops the outage without reporting a reconnect', async () => {
  const { store, load, real } = setup();
  try {
    await store.boot();
    load.mockResolvedValueOnce(real.offline());
    await store.probeOnce();
    expect(store.get().net).toEqual({ down: false });
    expect(store.get().models).toEqual([]);
    expect(store.get().ui.toasts.map(({ text }) => text)).not.toContain('Connected again');
  } finally {
    await store.quiesce();
  }
});

it('closing waits for an offline probe that is applying the new session', async () => {
  const { store, load, real } = setup();
  const release = gate<void>();
  try {
    await store.boot();
    load.mockImplementation(async () => {
      await release.promise;
      return real.load();
    });
    const probe = store.probeOnce();
    const closed = vi.fn();
    const draining = store.quiesce().then(closed);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([probe, draining]);
    expect(store.get().models.length).toBeGreaterThan(0);
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

it.each(['failed', 'signedOut', 'rejected'] as const)(
  '%s still halts at the session step and allows Retry',
  async (kind) => {
    const { store, load, real } = setup();
    try {
      const message = 'Cannot load the session';
      load.mockResolvedValueOnce(fail(kind === 'signedOut' ? signedOut(message) : { kind, message }));
      await store.boot();
      expect(store.get().boot).toEqual({ stage: 'session', error: 'Cannot load the session' });
      expect(store.get().net.down).toBe(false);
      load.mockImplementation(real.load);
      await store.retryBoot();
      expect(load).toHaveBeenLastCalledWith({ retry: true });
      expect(store.get().boot.stage).toBe('ready');
    } finally {
      await store.quiesce();
    }
  },
);

it('a share retry can finish boot without announcing a model reconnect', async () => {
  const seeded = make();
  const list = vi.spyOn(seeded.repo, 'list');
  list.mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Share is unreachable' }));
  const { store, load } = setup({ repo: seeded.repo });
  try {
    await store.boot();
    expect(store.get().boot).toEqual({ stage: 'deals', error: 'Share is unreachable' });
    await store.probeOnce();
    expect(store.get().boot).toEqual({ stage: 'ready' });
    expect(store.get().net).toMatchObject({ down: true, modelWhy: expect.stringContaining('401 Invalid API key.') });
    expect(store.get().ui.toasts.map(({ text }) => text)).not.toContain('Connected again');
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    await store.quiesce();
    await seeded.store.quiesce();
  }
});

it('an offline Store can read all questions across several saved deals', async () => {
  const seeded = make();
  await seeded.store.boot();
  const names = ['Cedar', 'Rowan', 'Larch', 'Alder'];
  for (const [index, name] of names.entries()) {
    resultValue(await seeded.store.dispatch(CreateDeal, { name, folders: [] }));
    const dealId = Object.values(seeded.store.get().deals).find((deal) => deal.name === `Project ${name}`)!.id;
    const rows = Array.from({ length: 500 }, (_, offset) => ({
      n: offset + 1, text: scaleQuestionText(index * 500 + offset), askedBy: 'Counsel',
      received: '2026-11-01', workstream: 'Financing', priority: '', response: '', respondedBy: '',
      responded: '', status: '',
    } as const));
    resultValue(await seeded.store.dispatch(ImportQuestions, { dealId, rows }));
  }
  await seeded.store.quiesce();
  const { store, catalog } = setup({ repo: seeded.repo });
  try {
    await store.boot();
    expect(Object.values(store.get().deals)).toHaveLength(names.length);
    for (const deal of Object.keys(store.get().deals)) {
      expect(await catalog.dispatch({ name: 'ListQuestions', input: { deal, status: 'all' } }))
        .toMatchObject({ ok: true, value: { data: { total: 500 } } });
    }
  } finally {
    await store.quiesce();
  }
});

it.each(['jdoe', 'other.user'])('offline chat in flight follows the recovered identity %s', async (name) => {
  const { store, load, real, catalog } = setup();
  const started = gate<string>();
  const release = gate<void>();
  store.services.ai.answer = async ({ model }) => {
    started.resolve(model);
    await release.promise;
    return ok({ text: 'The covenant is quarterly.', sources: [] });
  };
  try {
    await store.boot();
    const unknown = { allDeals: true, message: 'What is due?', model: 'fixture-model' };
    expect(await catalog.dispatch({ name: 'Chat', input: unknown })).toMatchObject({
      ok: false, error: { message: 'Unknown model "fixture-model". Choose from fast, standard, thorough.' },
    });
    const pending = catalog.dispatch({ name: 'Chat', input: { allDeals: true, message: 'What is due?' } });
    expect(await started.promise).toBe('standard');
    const session = resultValue(await real.load());
    load.mockResolvedValue(ok({
      ...session, user: { ...session.user, name },
      models: [...session.models, { id: 'fixture-model', name: 'Fixture model' }],
    }));
    await store.probeOnce();
    release.resolve();
    expect(await pending).toMatchObject(name === 'jdoe' ? { ok: true } : { ok: false });
    if (name !== 'jdoe') {
      expect(Object.values(store.get().threads).flat().some(({ text }) => text === 'The covenant is quarterly.'))
        .toBe(false);
    }
    expect(store.get().user?.name).toBe(name);
    expect(await catalog.dispatch({ name: 'Chat', input: unknown })).toMatchObject({ ok: true });
    expect(store.get().ui.toasts.filter(({ text }) => text === 'Connected again')).toHaveLength(1);
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

it('reconnect writes a kept draft reply without asking the model again', async () => {
  const { store, repo, load, real } = setup();
  const reply = 'The license renews at the end of each financial year.';
  const draft = vi.fn().mockResolvedValue(ok({ status: 'found', text: reply, sources: [] }));
  store.services.ai.draft = draft;
  Object.assign(store.replyWait, { first: 10, max: 30 });
  try {
    await store.boot();
    resultValue(await store.dispatch(CreateDeal, { name: 'Cedar', folders: [] }));
    const [dealId] = Object.keys(store.get().deals);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When does the license renew?' }));
    const [questionId] = Object.keys(store.get().questions);
    const restore = refuse(repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'),
      () => Object.assign(new Error('The share is temporarily unavailable.'), { code: 'EIO' }));
    try {
      const { opId } = resultValue(await startQuestionDraft(store, { dealId, questionId }));
      await store.settled(opId);
      await vi.waitFor(() => expect(store.hasKeptReply(opId)).toBe(true));
    } finally {
      restore();
    }
    load.mockImplementation(real.load);
    await store.probeOnce();
    await vi.waitFor(() => expect(store.get().questions[questionId].draft).toMatchObject({
      status: 'found', text: reply,
    }));
    expect(draft).toHaveBeenCalledOnce();
  } finally {
    await store.quiesce();
  }
});

it('settling a new sign-in waits for its own session if an older probe is in flight', async () => {
  const { store, load, signedIn, real } = setup();
  const oldProbe = gate<void>();
  const newLoad = gate<void>();
  const started = gate<void>();
  try {
    await store.boot();
    load.mockImplementationOnce(async () => {
      await oldProbe.promise;
      return real.load();
    });
    load.mockImplementationOnce(async () => {
      started.resolve();
      await newLoad.promise;
      return real.load();
    });
    const probe = store.probeOnce();
    signedIn.revision++;
    const complete = vi.fn();
    const settled = store.settleSignIn().then(complete);
    await vi.waitFor(() => expect(store.readOnly()).not.toBeNull());
    expect(complete).not.toHaveBeenCalled();
    oldProbe.resolve();
    await started.promise;
    expect(store.get().net.down).toBe(true);
    expect(complete).not.toHaveBeenCalled();
    newLoad.resolve();
    await Promise.all([probe, settled]);
    expect(complete).toHaveBeenCalledWith(null);
    expect(store.get().net).toEqual({ down: false });
  } finally {
    oldProbe.resolve();
    newLoad.resolve();
    await store.quiesce();
  }
});
