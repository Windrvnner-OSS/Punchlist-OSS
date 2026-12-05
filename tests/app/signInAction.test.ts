// @vitest-environment node
import { inspect } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { tokenHolder } from '../../src/backend/signInToken';
import { control, SERVICE } from '../../src/control';
import { fail, ok, resultValue } from '../../src/domain/result';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices, type FolderRuntime } from '../../src/host/runtime';
import type { AiSignIn, SignInStatus } from '../../src/ports';
import { id, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';

const methods = vi.hoisted(() => ({ apiKey: true }));
vi.mock(import('../../src/control'), async (importOriginal) => {
  const original = await importOriginal();
  const signIn = {
    ...original.control.signIn,
    get apiKey() {
      return methods.apiKey;
    },
  };
  return { ...original, control: { ...original.control, signIn } };
});

const key = 'sk-test-CANARY';
const signedOut = { signedIn: false, sso: false, apiKey: true };
const signedIn = { ...signedOut, signedIn: true };
const headlessSignIn = (holder = tokenHolder({ waitMs: 0 })) =>
  hostSignIn({ holder, validate: async () => ok(undefined) });

afterEach(() => vi.restoreAllMocks());

function withSignIn(
  signin: AiSignIn,
  run: (session: ReturnType<typeof createCatalogSession>, runtime: FolderRuntime) => Promise<void>,
) {
  return withCatalogHost(async (host) => {
    const runtime = host.active()!;
    const session = createCatalogSession(runtime.store, { kind: 'outside' });
    try {
      await run(session, runtime);
    } finally {
      session.dispose();
    }
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
}

const action = (data: unknown) => ok({ kind: 'action', data });
const request = (input: unknown, submissionId?: string) => ({ name: 'SignIn', input, submissionId });
const refusal = (kind: string, message: string) => ({ ok: false, error: { kind, message } });

test('one peer can paste a key and another can read the same status', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const signin = headlessSignIn(holder);
  await withSignIn(signin, async (session, { store }) => {
    expect(await session.dispatch(request({ status: true }))).toEqual(action(signedOut));
    expect(holder.signedIn()).toBe(false);
    expect(await session.dispatch(request({ key }))).toEqual(action(signedIn));
    const desktop = createCatalogSession(store, { kind: 'desktop' });
    try {
      expect(await desktop.dispatch(request({ status: true }))).toEqual(action(signedIn));
    } finally {
      desktop.dispose();
    }
  });
});

test.each([{}, { key, status: true }, { sso: true, status: true }, { key, sso: true }])(
  'requires exactly one sign-in operation, case %#',
  async (input) => {
    await withSignIn(headlessSignIn(), async (session) => {
      expect(await session.dispatch(request(input))).toEqual(
        refusal('invalid', 'Pass exactly one of key, sso, status, or callback.'),
      );
    });
  },
);

test.each(['', ' \t '])('refuses a blank key, case %#', async (blank) => {
  await withSignIn(headlessSignIn(), async (session) => {
    expect(await session.dispatch(request({ key: blank }))).toEqual(
      refusal('invalid', `${SERVICE} didn’t accept that key.`),
    );
  });
});

test.each(['invalid', 'unreachable'] as const)('a %s check leaves the current key in use', async (kind) => {
  const current = 'existing-test-token';
  const holder = tokenHolder({ token: current, waitMs: 0 });
  const signin = hostSignIn({ holder, validate: async () => fail({ kind, message: 'Check failed' }) });
  await withSignIn(signin, async (session) => {
    const message = kind === 'invalid' ? `${SERVICE} didn’t accept that key.` : `${SERVICE} can’t be reached.`;
    expect(await session.dispatch(request({ key }))).toEqual(refusal(kind, message));
    expect(await holder.get()).toBe(current);
    expect(await session.dispatch(request({ status: true }))).toEqual(action(signedIn));
  });
});

test('headless SSO reports that it needs the desktop app', async () => {
  await withSignIn(headlessSignIn(), async (session) => {
    expect(await session.dispatch(request({ sso: true }))).toEqual({
      ok: false,
      error: { kind: 'rejected', reason: 'unavailable', message: 'Single sign-on needs the desktop app.' },
    });
  });
});

test('an API key cannot be used when the control file turns it off', async () => {
  methods.apiKey = false;
  try {
    const holder = tokenHolder({ waitMs: 0 });
    const signin = headlessSignIn(holder);
    await withSignIn(signin, async (session) => {
      expect(await session.dispatch(request({ key }))).toEqual(
        refusal('failed', 'Signing in with an API key is turned off.'),
      );
      expect(holder.signedIn()).toBe(false);
    });
  } finally {
    methods.apiKey = true;
  }
});

test('the window uses public settings entries without widening its catalog scope', async () => {
  await withSignIn(headlessSignIn(), async (_session, { store }) => {
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    try {
      expect(await window.dispatch({ name: 'SignIn', input: { status: true } })).toEqual(action(signedOut));
      expect(await window.dispatch({ name: 'TeamFolder', input: {} })).toMatchObject({ ok: true });
      expect(await window.dispatch({ name: 'Model', input: {} })).toMatchObject({ ok: true });
      for (const name of ['StartInstall', 'SignInStatus', 'StartSso', 'UseApiKey', 'SharedFolderStatus',
        'PickSharedFolder', 'UseSharedFolder', 'SignInFromNotice', 'ListDeals']) {
        expect(await window.dispatch({ name, input: {} })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      }
    } finally {
      window.dispose();
    }
  });
});

test('a malformed status field never exposes the key in public or window status', async () => {
  const signin: AiSignIn = {
    ...headlessSignIn(),
    status: async () => ok({ ...signedIn, firstSetup: key } as unknown as SignInStatus),
  };
  await withSignIn(signin, async (session, { store }) => {
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    try {
      const publicStatus = await session.dispatch(request({ status: true }));
      const windowStatus = await window.dispatch({ name: 'SignIn', input: { status: true } });
      expect(JSON.stringify([publicStatus, windowStatus])).not.toContain(key);
      for (const result of [publicStatus, windowStatus]) {
        expect(result).toEqual(refusal('failed', 'Sign-in status could not be read.'));
      }
    } finally {
      window.dispose();
    }
  });
});

async function signInView(runtime: FolderRuntime) {
  const stop = runtime.store.watchSignIn();
  try {
    await vi.waitFor(() => expect(runtime.snapshot().view.status.signin).toMatchObject({
      out: false,
    }));
    return runtime.snapshot().view;
  } finally {
    stop();
  }
}

test('the public entry neither echoes nor retains the key', async () => {
  const signin: AiSignIn = {
    paste: vi.fn<AiSignIn['paste']>()
      .mockResolvedValueOnce(ok(undefined))
      .mockResolvedValueOnce(fail({ kind: 'invalid', message: key, fields: { key } }))
      .mockResolvedValueOnce(fail({ kind: 'unreachable', message: key }))
      .mockImplementationOnce(() => { throw new Error(key); }),
    status: async () => ok({ ...signedIn, sso: true, problem: key, credential: key }),
    signIn: async () => ok(undefined),
  };
  await withSignIn(signin, async (session, runtime) => {
    const { repo } = runtime.backend;
    const before = {
      journal: resultValue(await repo.list('op')),
      audit: resultValue(await repo.audit(id(0))),
      history: runtime.snapshot().view.buckets.threads,
    };
    const submission = request({ key }, 'sign-in-submission');
    const streams = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockReturnValue(true));
    const logMethods = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace'] as const;
    const logs = logMethods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const transactions = vi.spyOn(repo, 'transaction');
    try {
      const status = { ...signedIn, sso: true, problem: 'Single sign-on did not work. Use an API key.' };
      const results = [await session.dispatch(submission)];
      expect(results[0]).toEqual(action(status));
      results.push(await session.dispatch(submission));
      expect(results[1]).toEqual(refusal('invalid', `${SERVICE} didn’t accept that key.`));
      results.push(await session.dispatch(submission));
      expect(results[2]).toEqual(refusal('unreachable', `${SERVICE} can’t be reached.`));
      results.push(await session.dispatch(submission));
      expect(results[3]).toEqual(refusal('failed', `${SERVICE} couldn’t check that key.`));
      const malformed = await session.dispatch(request({ key: { value: key } }));
      expect(malformed).toEqual(refusal('invalid', 'The key must be a string.'));
      const extra = await session.dispatch(request({ key, [key]: true }));
      expect(extra).toEqual(refusal('invalid', 'Invalid sign-in input.'));
      expect(signin.paste).toHaveBeenCalledTimes(4);
      const view = await signInView(runtime);
      const catalog = session.describe();
      const description = catalog.find(({ name }) => name === 'SignIn');
      expect(description?.inputSchema).toMatchObject({
        properties: {
          key: { description: expect.any(String) },
          sso: { description: expect.any(String) },
          status: { description: expect.any(String) },
        },
      });
      const journal = resultValue(await repo.list('op'));
      expect(journal).toEqual(before.journal);
      expect(transactions).not.toHaveBeenCalled();
      const audit = resultValue(await repo.audit(id(0)));
      expect(audit).toEqual(before.audit);
      expect(view.buckets.threads).toEqual(before.history);
      const writes = streams.flatMap((spy) => spy.mock.calls.map(([chunk]) => String(chunk)));
      const diagnostics = logs.flatMap((spy) => spy.mock.calls.map((args) => inspect(args, { depth: null })));
      const exposed = [results, malformed, extra, catalog, view, journal, audit, writes, diagnostics];
      expect(JSON.stringify(exposed)).not.toContain(key);
    } finally {
      for (const spy of [...streams, ...logs, transactions]) spy.mockRestore();
    }
  });
});

// ---- the account sign-in through the public command (#1739) ----------------------------------------

const address = 'http://127.0.0.1:1455/auth/callback?code=secret-code-9&state=abc';
const accountSignIn = (over: Partial<AiSignIn> = {}): AiSignIn => ({
  status: async () => ok({ signedIn: false, sso: true, apiKey: false, link: 'https://auth.example.test/go?state=abc' }),
  signIn: async () => ok(undefined),
  paste: async () => fail({ kind: 'invalid', message: 'no key' }),
  ...over,
});

test('SignIn takes the pasted address as the one operation, and the status carries the link', async () => {
  let taken = '';
  const signin = accountSignIn({ complete: async (value) => { taken = value; return ok(undefined); } });
  await withSignIn(signin, async (session) => {
    const started = await session.dispatch(request({ sso: true }));
    expect(started).toMatchObject({ ok: true, value: { data: { link: 'https://auth.example.test/go?state=abc' } } });
    expect((await session.dispatch(request({ callback: address }))).ok).toBe(true);
    expect(taken).toBe(address);
    for (const input of [{ callback: address, sso: true }, { callback: address, key }, { callback: '' }]) {
      expect((await session.dispatch(request(input))).ok).toBe(false);
    }
  });
});

test('a refused address is a fixed refusal that names no part of it, however it fails', async () => {
  const fails = [
    fail({ kind: 'invalid' as const, message: `bad ${address}` }),
    fail({ kind: 'failed' as const, message: address }),
  ];
  for (const result of fails) {
    await withSignIn(accountSignIn({ complete: async () => result }), async (session) => {
      const reply = await session.dispatch(request({ callback: address }));
      expect(reply.ok).toBe(false);
      expect(inspect(reply, { depth: 9 })).not.toMatch(/secret-code-9|abc/);
    });
  }
  await withSignIn(accountSignIn(), async (session) => {
    const reply = await session.dispatch(request({ callback: address }));
    expect(reply.ok).toBe(false);
    expect(inspect(reply, { depth: 9 })).not.toContain('secret-code-9');
  });
});

test('a malformed address is refused without echoing it', async () => {
  await withSignIn(accountSignIn({ complete: async () => ok(undefined) }), async (session) => {
    const reply = await session.dispatch(request({ callback: 42, extra: address }));
    expect(reply.ok).toBe(false);
    expect(inspect(reply, { depth: 9 })).not.toContain('secret-code-9');
  });
});

test('a link that is not a web address is not passed on', async () => {
  const signin = accountSignIn({
    status: async () => ok({ signedIn: false, sso: true, apiKey: false, link: 'javascript:alert(1)' }),
  });
  await withSignIn(signin, async (session) => {
    const reply = await session.dispatch(request({ status: true }));
    expect(inspect(reply, { depth: 9 })).not.toContain('javascript');
  });
});

test('hosted login clears the signed-out state before returning to the next command', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  await withSignIn(headlessSignIn(holder), async (session, { store }) => {
    const stop = store.watchSignIn(60_000);
    try {
      await vi.waitFor(() => expect(store.readOnly()).not.toBeNull());
      expect(await session.dispatch(request({ key }))).toEqual(action(signedIn));
      expect(store.readOnly()).toBeNull();
    } finally {
      stop();
    }
  });
});

test('hosted login stops waiting for a stalled session without allowing writes', async () => {
  await withSignIn(headlessSignIn(), async (session, { store }) => {
    expect(await session.dispatch(request({ key }))).toEqual(action(signedIn));

    const load = store.services.session.load.bind(store.services.session);
    const stalled = gate<Awaited<ReturnType<typeof load>>>();
    const reload = vi.spyOn(store.services.session, 'load').mockReturnValueOnce(stalled.promise);
    vi.useFakeTimers();
    const reply = vi.fn();
    const login = session.dispatch(request({ key: 'replacement-test-token' })).then(reply);
    try {
      await vi.advanceTimersByTimeAsync(control.timings.modelWait - 1);
      expect(reload).toHaveBeenCalledOnce();
      expect(reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reply).toHaveBeenCalledWith(action(signedIn));
      expect(store.readOnly()).not.toBeNull();
    } finally {
      vi.useRealTimers();
      stalled.resolve(await load());
      await login;
    }
  });
});
