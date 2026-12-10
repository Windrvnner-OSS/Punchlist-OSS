// @vitest-environment node
import { inspect } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { validateKey } from '../../src/backend/keyCheck';
import { tokenHolder } from '../../src/backend/signInToken';
import { SERVICE } from '../../src/control';
import { fail, ok, resultValue } from '../../src/domain/result';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices, type FolderRuntime } from '../../src/host/runtime';
import type { AiSignIn, SignInStatus } from '../../src/ports';
import { id, withCatalogHost } from '../host/dispatchCatalogFixture';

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
const signedOut = { signedIn: false, waiting: false, sso: false, apiKey: true };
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
    const session = createCatalogSession(runtime.store);
    try {
      await run(session, runtime);
    } finally {
      session.dispose();
    }
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
}

const action = (data: unknown) => ok({ kind: 'action', data });
const request = (input: unknown, submissionId?: string) => ({ name: 'SignIn', input, submissionId });
const refusal = (kind: string, message: string, cause?: string) => ({
  ok: false, error: { kind, message, ...(cause ? { cause } : {}) },
});

test('one peer can paste a key and another can read the same status', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const signin = headlessSignIn(holder);
  await withSignIn(signin, async (session, { store }) => {
    expect(await session.dispatch(request({ status: true }))).toEqual(action(signedOut));
    expect(holder.signedIn()).toBe(false);
    expect(await session.dispatch(request({ key }))).toEqual(action(signedIn));
    const peer = createCatalogSession(store);
    try {
      expect(await peer.dispatch(request({ status: true }))).toEqual(action(signedIn));
    } finally {
      peer.dispose();
    }
  });
});

test.each([
  {}, { key, status: true }, { sso: true, status: true }, { key, sso: true },
  { logout: true, status: true }, { logout: true, sso: true },
])(
  'requires exactly one sign-in operation, case %#',
  async (input) => {
    await withSignIn(headlessSignIn(), async (session) => {
      expect(await session.dispatch(request(input))).toEqual(
        refusal('invalid', 'Pass exactly one of key, sso, status, callback, or logout.'),
      );
    });
  },
);

test.each(['', ' \t ', 'sk-clé'])('refuses a malformed key before probing, case %#', async (candidate) => {
  const validate = vi.fn(async () => ok(undefined));
  const signin = hostSignIn({ holder: tokenHolder({ waitMs: 0 }), validate });
  await withSignIn(signin, async (session) => {
    expect(await signin.paste(candidate)).toMatchObject(refusal('invalid', 'That is not an API key.'));
    expect(await session.dispatch(request({ key: candidate }))).toEqual(fail({
      kind: 'invalid', message: 'That is not an API key.', reason: 'malformedKey',
    }));
  });
  expect(validate).not.toHaveBeenCalled();
});

test('a failed probe uses the host wording and keeps the active key', async () => {
  const current = 'existing-test-token';
  const holder = tokenHolder({ token: current, waitMs: 0 });
  const validate = (candidate: string) => validateKey(candidate, () => ({
    async checkSignIn() {
      throw new Error(`Unexpected service response for ${candidate}`);
    },
  }));
  const signin = hostSignIn({ holder, validate });
  await withSignIn(signin, async (session) => {
    const said = 'Unexpected service response for ***';
    const expected = refusal('unreachable', `${SERVICE} couldn’t check that key.`, said);
    expect(await signin.paste(key)).toMatchObject(expected);
    expect(await session.dispatch(request({ key }))).toEqual(fail({
      kind: 'unreachable', reason: 'keyUnchecked', message: `${SERVICE} couldn’t check that key.`, cause: said,
    }));
    expect(await holder.get()).toBe(current);
  });
});

test.each(['invalid', 'unreachable'] as const)('a %s check leaves the current key in use', async (kind) => {
  const current = 'existing-test-token';
  const holder = tokenHolder({ token: current, waitMs: 0 });
  const signin = hostSignIn({ holder, validate: async () => fail({ kind, message: 'Check failed' }) });
  await withSignIn(signin, async (session) => {
    const message = kind === 'invalid' ? `${SERVICE} didn’t accept that key.` : `${SERVICE} can’t be reached.`;
    expect(await session.dispatch(request({ key }))).toEqual(refusal(kind, message, 'Check failed'));
    expect(await holder.get()).toBe(current);
    expect(await session.dispatch(request({ status: true }))).toEqual(action(signedIn));
  });
});

test('unconfigured single sign-on reports that it is unavailable', async () => {
  await withSignIn(headlessSignIn(), async (session) => {
    expect(await session.dispatch(request({ sso: true }))).toEqual({
      ok: false,
      error: { kind: 'rejected', reason: 'unavailable', message: 'Single sign-on is not configured for this host.' },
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

test('a malformed status field never exposes credential data in catalog output', async () => {
  const signin: AiSignIn = {
    ...headlessSignIn(),
    status: async () => ok({ ...signedIn, apiKey: key } as unknown as SignInStatus),
  };
  await withSignIn(signin, async (session) => {
    const result = await session.dispatch(request({ status: true }));
    expect(JSON.stringify(result)).not.toContain(key);
    expect(result).toEqual(refusal('failed', 'Sign-in status could not be read.'));
  });
});

async function observedSignIn(runtime: FolderRuntime) {
  const stop = runtime.store.watchSignIn();
  try {
    await vi.waitFor(() => expect(runtime.store.get().signin).toMatchObject({ out: false }));
    const { signin, threads } = runtime.store.get();
    return { signin, threads };
  } finally {
    stop();
  }
}

const refusedProblem = 'The account sign-in refused the token request';

test('the public entry neither echoes nor retains the key', async () => {
  const signin: AiSignIn = {
    paste: vi.fn<AiSignIn['paste']>()
      .mockResolvedValueOnce(ok(undefined))
      .mockResolvedValueOnce(fail({ kind: 'invalid', message: key, fields: { key } }))
      .mockResolvedValueOnce(fail({ kind: 'unreachable', message: key }))
      .mockImplementationOnce(() => { throw new Error(key); }),
    status: async () => ok({ ...signedIn, sso: true, problem: refusedProblem, credential: key }),
    signIn: async () => ok(undefined),
  };
  await withSignIn(signin, async (session, runtime) => {
    const { repo } = runtime.backend;
    const before = {
      journal: resultValue(await repo.list('op')),
      audit: resultValue(await repo.audit(id(0))),
      history: runtime.store.get().threads,
    };
    const submission = request({ key }, 'sign-in-submission');
    const streams = [process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockReturnValue(true));
    const logMethods = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'trace'] as const;
    const logs = logMethods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const transactions = vi.spyOn(repo, 'transaction');
    try {
      const status = { ...signedIn, sso: true, problem: `${refusedProblem}. Use an API key.` };
      const results = [await session.dispatch(submission)];
      expect(results[0]).toEqual(action(status));
      results.push(await session.dispatch(submission));
      expect(results[1]).toEqual({
        ...refusal('invalid', `${SERVICE} didn’t accept that key.`, '***'),
        error: {
          kind: 'invalid', message: `${SERVICE} didn’t accept that key.`, cause: '***', fields: { key: '***' },
        },
      });
      results.push(await session.dispatch(submission));
      expect(results[2]).toEqual(refusal('unreachable', `${SERVICE} can’t be reached.`, '***'));
      results.push(await session.dispatch(submission));
      expect(results[3]).toEqual(refusal('failed', `${SERVICE} couldn’t check that key.`, '***'));
      const malformed = await session.dispatch(request({ key: { value: key } }));
      expect(malformed).toEqual(refusal('invalid', 'The key must be a string.'));
      const extra = await session.dispatch(request({ key, [key]: true }));
      expect(extra).toEqual(refusal('invalid', 'Invalid sign-in input.'));
      expect(signin.paste).toHaveBeenCalledTimes(4);
      const view = await observedSignIn(runtime);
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
      expect(view.threads).toEqual(before.history);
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
  status: async () => ok({
    signedIn: false, waiting: false, sso: true, apiKey: false, link: 'https://auth.example.test/go?state=abc',
  }),
  signIn: async () => ok(undefined),
  paste: async () => fail({ kind: 'invalid', message: 'no key' }),
  ...over,
});

test('SignIn takes the pasted address as the one operation, and the status carries the link', async () => {
  let taken = '';
  const signin = accountSignIn({
    async status() {
      const link = taken ? undefined : 'https://auth.example.test/go?state=abc';
      return ok({ signedIn: !!taken, waiting: false, sso: true, apiKey: false, link });
    },
    async complete(value) {
      taken = value;
      return ok(undefined);
    },
  });
  await withSignIn(signin, async (session) => {
    const started = await session.dispatch(request({ sso: true }));
    expect(started).toMatchObject({ ok: true, value: { data: { link: 'https://auth.example.test/go?state=abc' } } });
    expect(await session.dispatch(request({ callback: address }))).toEqual(action({
      signedIn: true, waiting: false, sso: true, apiKey: false,
    }));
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
    status: async () => ok({ signedIn: false, waiting: false, sso: true, apiKey: false, link: 'javascript:alert(1)' }),
  });
  await withSignIn(signin, async (session) => {
    const reply = await session.dispatch(request({ status: true }));
    expect(inspect(reply, { depth: 9 })).not.toContain('javascript');
  });
});

test('SignIn logout signs the host out and reports the status', async () => {
  let out = false;
  const signin = accountSignIn({
    status: async () => ok({ signedIn: !out, waiting: false, sso: true, apiKey: false }),
    async signOut() {
      out = true;
      return ok(undefined);
    },
  });
  await withSignIn(signin, async (session) => {
    expect(await session.dispatch(request({ logout: true }))).toEqual(action({
      signedIn: false, waiting: false, sso: true, apiKey: false,
    }));
  });
});

test('SignIn logout says so when the saved sign-in could not be removed, and where it is not offered', async () => {
  const failing = accountSignIn({ signOut: async () => fail({ kind: 'failed', message: 'could not remove it' }) });
  await withSignIn(failing, async (session) => {
    expect(await session.dispatch(request({ logout: true }))).toEqual(refusal('failed', 'could not remove it'));
  });
  await withSignIn(accountSignIn(), async (session) => {
    expect(await session.dispatch(request({ logout: true }))).toEqual(refusal('notFound', 'Action is not available'));
  });
});

test('a spend cap is shown by the key probe and the public sign-in command without exposing the key', async () => {
  const holder = tokenHolder({ token: 'existing-test-token', waitMs: 0 });
  const validate = (candidate: string) => validateKey(candidate, () => ({
    async checkSignIn() {
      throw Object.assign(new Error(`Budget reached for ${candidate}. Resets at 00:00 UTC.`), {
        code: 'unreachable', reason: 'quota', provider: 'openai', model: 'probe-model',
      });
    },
  }));
  const signin = hostSignIn({ holder, validate });
  const message = 'Budget reached for ***. Resets at 00:00 UTC.';
  const expected = refusal('unreachable', message, `openai (probe-model): ${message}`);
  await withSignIn(signin, async (session) => {
    expect(await signin.paste(key)).toMatchObject(expected);
    expect(await session.dispatch(request({ key }))).toMatchObject(expected);
    expect(await holder.get()).toBe('existing-test-token');
  });
});

test('D2 failure text carries cause and identity (sign-in status)', async () => {
  const signin = accountSignIn({ status: async () => fail({
    kind: 'conflict', recordId: 'sign-in-record-id', expected: 4, actual: 7,
    message: 'Status read refused', cause: 'Service (model): exact refusal',
  }) });
  await withSignIn(signin, async (session) => {
    const outcome = await session.dispatch(request({ status: true }));
    expect(outcome).toMatchObject({ ok: false, error: {
      kind: 'conflict', recordId: 'sign-in-record-id', expected: 4, actual: 7,
      message: expect.stringContaining('sign-in-record-id'),
    } });
    const message = !outcome.ok && outcome.error.message;
    expect(message).toContain('actual: 7');
    expect(message).toContain('Service (model): exact refusal');
  });
});
