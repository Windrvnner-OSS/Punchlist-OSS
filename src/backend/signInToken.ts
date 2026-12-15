/**
 * Intelligence's sign-in token, as a connector sees it (src/backend/north.ts, src/backend/claude.ts): one place that
 * holds the current token or API key, hands it to each call, and makes calls wait while nobody is signed in.
 *
 * A person signs in by pasting an API key or with a provider's browser flow. The host supplies that credential
 * through `set` and the holder drops it on refusal or expiry.
 *
 * The CLI host only waits when a request admitted signed in loses its credential to refusal or expiry.
 * Losing the connection ends the wait. Background calls and requests admitted signed out fail without waiting.
 * A shared check still releases its claims after the existing `withSignInCap` wait cap.
 * The token is never logged and never put in an error message.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { PROVIDER } from '../control';
import { expected } from '../domain/errors';
import { mergeStopSignals } from '../domain/stopSignals';
import { noted } from '../ports/errorNotes';
import { endedForStop, markCut } from './stopCut';

/** true for a token shaped like a JWT: three base64url parts, the first two JSON (a header with `alg`, and a payload) */
export function isJwt(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return false;
  try {
    const head = JSON.parse(b64url(parts[0]));
    JSON.parse(b64url(parts[1]));
    return typeof head?.alg === 'string';
  } catch (error) {
    // a token whose parts are not JSON is not a JWT
    expected(error, SyntaxError);
    return false;
  }
}

/** a JWT's expiry in milliseconds since 1970, or null when it has none or is not a JWT */
export function jwtExpiry(token: string): number | null {
  if (!isJwt(token)) return null;
  try {
    const exp = (JSON.parse(b64url(token.split('.')[1])) as { exp?: unknown } | null)?.exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch (error) {
    expected(error, SyntaxError);
    return null;
  }
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** the failure a call gets when it has waited for sign-in long enough; the backend retries it like an unreachable service */
export const signedOut = () => Object.assign(
  new Error(`Waiting for someone to sign in to ${PROVIDER}.`), { code: 'unreachable', signedOut: true },
);

const capped = new AsyncLocalStorage<number>();

/**
 * Runs `fn` with every sign-in wait inside it capped at `ms`. A check round's share runs under it: a call that waits on
 * sign-in with no end would hold the round's claimed pieces while the PC stays live, so no other PC could take them.
 * With the cap, the batch fails as unreachable, its claim is released and the check is tried again after sign-in.
 */
export const withSignInCap = <T,>(ms: number, fn: () => Promise<T>): Promise<T> => capped.run(ms, fn);

export interface Credential {
  readonly token: string;
  readonly kind: 'sso' | 'apiKey';
  readonly expiresAt?: number;
  /** this credential renews the sign-in already held, so it is not a new sign-in and keeps the revision */
  readonly renewed?: boolean;
}

export interface SignInToken {
  /** Cloud transports distinguish a pasted key from a sign-in credential. */
  credential?(waitMs?: number): Promise<Credential>;
  /** the token to send, waiting while nobody is signed in: until a sign-in, or up to `waitMs` (the holder's own cap unless given) where there is one */
  get(waitMs?: number): Promise<string>;
  /** the provider refused this token: drop it (unless a newer one has been set meanwhile) and ask for a sign-in */
  refused(token: string): void;
}

export async function credentialFrom(source: string | SignInToken): Promise<Credential> {
  if (typeof source === 'string') return { token: source, kind: 'apiKey' };
  return source.credential ? source.credential() : { token: await source.get(), kind: 'apiKey' };
}

export interface TokenHolder extends SignInToken {
  /** Let a signed-in caller wait for replacement credentials after refusal or expiry. */
  withRequest<T>(signal: AbortSignal, run: () => Promise<T>, onPause?: () => void): Promise<T>;
  credential(waitMs?: number): Promise<Credential>;
  /** a new token from a sign-in; calls waiting for one carry on */
  set(token: string, details?: Omit<Credential, 'token'>): void;
  /** sign out: drop the token and release waiting calls */
  clear(): void;
  /** whether a token is held that has not expired */
  signedIn(): boolean;
  /** whether the token is not usable now but its renewal is expected, so the person is still signed in */
  renewing(): boolean;
  /** counts each sign-in or sign-out, so a replaced key can be told from the one before */
  revision(): number;
  /** the sign-in gave up (single sign-on refused every token) with nothing else coming: waiting calls fail as unreachable, and so do new ones until `set` or `tryAgain` */
  giveUp(): void;
  /** a person asked to sign in again: calls wait once more */
  tryAgain(): void;
  /** whether a call is waiting for someone to sign in right now */
  waiting(): boolean;
  /** the host holds what it needs to renew an access token that runs out: requests that arrive meanwhile wait for it */
  expectRenewal(on: boolean): void;
}

/** A token that ran out while its renewal is under way is still a sign-in (#1739): the one rule for it (#2275). */
export const signedInOrRenewing = (holder: Pick<TokenHolder, 'signedIn' | 'renewing'>) =>
  holder.signedIn() || holder.renewing();

interface TokenHolderOptions {
  waitMs?: number;
  now?: () => number;
  needed?: () => void;
  token?: string;
  details?: Omit<Credential, 'token'>;
}

type Waiter = (error?: Error) => void;

/**
 * The failure of a sign-in wait that its request's `signal` ended: marked as the stop's cut when that request's stop
 * (`stop`, the stop in force where the wait began) is what ended it (#2009).
 */
const endedWait = (signal: AbortSignal | undefined, stop: AbortSignal | undefined) =>
  endedForStop(signal, stop) ? markCut(signedOut()) : signedOut();

function waitForSignIn(waiting: Set<Waiter>, waitMs?: number, signal?: AbortSignal) {
  const stop = currentStopSignal();
  return new Promise<void>((resolve, reject) => {
    function finish(error?: Error) {
      waiting.delete(finish);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    }
    const cancel = () => finish(signal?.aborted ? endedWait(signal, stop) : signedOut());
    const timer = waitMs !== undefined && Number.isFinite(waitMs) ? setTimeout(cancel, waitMs) : undefined;
    waiting.add(finish);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

interface SignInRequest {
  owner: object;
  signal: AbortSignal;
  active: boolean;
  recovering: boolean;
  generation: number;
  onPause?: () => void;
}

const requests = new AsyncLocalStorage<SignInRequest | undefined>();

const stopScope = new AsyncLocalStorage<AbortSignal | undefined>();

/**
 * Runs `run` so that every model call inside it ends when `signal` aborts (#2009). A command opts in where it knows
 * its whole chain is foreground work that is safe to stop; the host does not stop every request's calls, because
 * background work a request starts would otherwise inherit the stop and lose its work.
 */
export const withStopSignal = <T,>(signal: AbortSignal | undefined, run: () => T): T => stopScope.run(signal, run);

/** The signal that stops the model calls running here, or none (#2009). */
export const currentStopSignal = (): AbortSignal | undefined => stopScope.getStore();

/**
 * The signal of the request this code serves: its caller's connection joined with the host closing (`stop host`), or
 * none (#2009). A folder switch does not abort it: requests finish on the folder they started on.
 */
export const currentRequestSignal = (): AbortSignal | undefined => requests.getStore()?.signal;

/**
 * Runs foreground work under the stop scope of the request that calls it, joined with `connection` where the caller
 * hands its own. Outside any request and without a connection it runs as it is (#2009).
 */
export function runStoppable<T>(run: () => T, connection?: AbortSignal): T {
  const signal = mergeStopSignals(connection, currentRequestSignal());
  if (!signal) return run();
  return withStopSignal(signal, run);
}

/**
 * Runs work a request starts that must outlive it (an index job, a shared read): it does not inherit the request's
 * stop. Only the stop scope is cleared, so a sign-in wait behaves as before (#2009).
 */
export const withoutStopSignal = <T,>(run: () => T): T => stopScope.run(undefined, run);

/**
 * Runs `run` so that its model calls also end when the host stops (`host`), on top of any stop it inherits. Work that
 * outlives a request (an effect, a round, an index job) ends with the host, never with that request alone (#2009).
 */
export function withHostStop<T>(host: AbortSignal | undefined, run: () => T): T {
  const current = currentStopSignal();
  if (!host || current === host) return run();
  return withStopSignal(mergeStopSignals(current, host), run);
}

/**
 * A model call's time limit, ended early when the command it serves is stopped (see `withStopSignal`). A DELETE is
 * cleanup of what the command stored, so it still goes out after a stop; skipped, it would leave the file behind.
 */
export function callSignal(timeoutMs: number, method = 'POST'): AbortSignal {
  const limit = AbortSignal.timeout(timeoutMs);
  if (method === 'DELETE') return limit;
  return mergeStopSignals(currentStopSignal(), limit);
}

/**
 * The starting request's pause notice, shared with the host-owned work it starts (#2009): whichever waits first
 * sends it, once, since its caller may still be waiting on it, as the first caller of a shared preview read is.
 */
function sharedPause(request: SignInRequest): (() => void) | undefined {
  if (!request.onPause) return undefined;
  return () => {
    const notify = request.onPause;
    request.onPause = undefined;
    notify?.();
  };
}

/**
 * Runs shared work a request starts, which other callers may join, under a sign-in request of its own that `host`
 * (the host's stop) owns (#2009). It keeps the starting request's sign-in state, so a refused or expired token still
 * waits for its replacement, but no caller's disconnect ends that wait. The starting caller still hears of the pause
 * while it waits (`sharedPause`). Outside any request it runs as it is.
 */
export function withHostSignIn<T>(host: AbortSignal | undefined, run: () => T): T {
  const request = requests.getStore();
  if (!request) return run();
  const signal = host ?? new AbortController().signal;
  return requests.run({ ...request, signal, onPause: sharedPause(request) }, run);
}

/** Host background work does not inherit the sign-in wait of the command that starts it. */
export const withoutSignInRequest = <T,>(run: () => T): T =>
  requests.run(undefined, () => stopScope.run(undefined, run));

/** Starts background work outside any sign-in wait and keeps it in `pending` until it settles. */
export function trackBackground(pending: Set<Promise<unknown>>, go: () => Promise<unknown>) {
  const work = withoutSignInRequest(go).catch((error: unknown) => noted(error, 'finishing background work'));
  pending.add(work);
  void work.finally(() => pending.delete(work));
}

function requestScope(signedIn: () => boolean, generation: () => number) {
  const owner = {};
  return {
    async withRequest<T>(signal: AbortSignal, run: () => Promise<T>, onPause?: () => void) {
      const request = { owner, signal, active: signedIn(), recovering: false, generation: generation(), onPause };
      try {
        return await requests.run(request, run);
      } finally {
        request.active = false;
      }
    },
    current() {
      const request = requests.getStore();
      return request?.owner === owner && request.active ? request : undefined;
    },
  };
}

function credentialSlot({ now = Date.now, token, details }: TokenHolderOptions) {
  let held: Credential = { kind: 'apiKey', ...details, token: token?.trim() || '' };
  let revision = 0;
  let expired = false;

  function drop() {
    held = { token: '', kind: 'apiKey' };
  }

  function usable() {
    if (!held.token) return undefined;
    const expires = held.expiresAt ?? jwtExpiry(held.token);
    return expires === null || expires > now() ? held : undefined;
  }

  return {
    usable,
    dropExpired() {
      if (held.token) {
        // Other admitted requests can encounter the same expiry after the first reader clears the token (#1739).
        expired = true;
        drop();
      }
      return expired;
    },
    refuse(token: string) {
      if (token !== held.token) return false;
      // Requests admitted signed in that have not yet read the credential recover from this loss too (#1739).
      expired = true;
      drop();
      return true;
    },
    replace(token: string, details?: Omit<Credential, 'token'>) {
      if (!details?.renewed) revision++;
      expired = false;
      held = { kind: 'apiKey', ...details, token: token.trim() };
      return !!held.token;
    },
    /** a credential was held and has since run out or been refused, and no replacement has been set */
    lost: () => expired || (!!held.token && !usable()),
    revision: () => revision,
  };
}

function signInWaits(defaultWait?: number) {
  const waiting = new Set<Waiter>();
  let generation = 0;
  let stopped = false;

  function check(request?: SignInRequest) {
    if (!request?.recovering) return;
    if (request.signal.aborted) throw endedWait(request.signal, currentStopSignal());
    if (request.generation !== generation) throw signedOut();
  }

  return {
    check,
    async wait(waitMs?: number, request?: SignInRequest) {
      const recovery = request?.recovering ? request : undefined;
      const cap = waitMs ?? (recovery ? capped.getStore() : defaultWait ?? capped.getStore());
      check(request);
      if (stopped || cap === 0) throw signedOut();
      const pending = waitForSignIn(waiting, cap, recovery?.signal);
      if (recovery?.onPause) {
        const notify = recovery.onPause;
        recovery.onPause = undefined;
        notify();
      }
      await pending;
    },
    release(stop = false) {
      if (stop) stopped = true;
      generation++;
      for (const finish of waiting) finish(signedOut());
    },
    resume() {
      stopped = false;
      for (const finish of waiting) finish();
    },
    retry() {
      stopped = false;
    },
    generation: () => generation,
    waiting: () => waiting.size > 0,
  };
}

export function tokenHolder(o: TokenHolderOptions): TokenHolder {
  const slot = credentialSlot(o);
  const waits = signInWaits(o.waitMs);
  const signedIn = () => !!slot.usable();
  let renewalExpected = false;
  // A request that arrives after the access token ran out waits for its renewal rather than failing signed out.
  const renewing = () => renewalExpected && !signedIn();
  const admitted = () => signedInOrRenewing({ signedIn, renewing });
  const scope = requestScope(admitted, waits.generation);
  let asked = false;

  function ask() {
    if (asked) return;
    asked = true;
    o.needed?.();
  }

  async function credential(waitMs?: number): Promise<Credential> {
    const request = scope.current();
    waits.check(request);
    const current = slot.usable();
    if (current) return current;
    const expired = slot.dropExpired();
    if ((expired || renewing()) && request) request.recovering = true;
    ask();
    const replacement = slot.usable();
    if (replacement) return replacement;
    await waits.wait(waitMs, request);
    return credential(waitMs);
  }

  return {
    withRequest: scope.withRequest,
    async get(waitMs) {
      return (await credential(waitMs)).token;
    },
    credential,
    refused(token) {
      const request = scope.current();
      if (request) request.recovering = true;
      if (slot.refuse(token)) ask();
    },
    set(token, details) {
      if (!slot.replace(token, details)) return;
      asked = false;
      waits.resume();
    },
    clear() {
      slot.replace('');
      asked = false;
      waits.release();
    },
    giveUp: () => waits.release(true),
    tryAgain() {
      asked = false;
      waits.retry();
    },
    signedIn,
    renewing,
    revision: slot.revision,
    waiting: waits.waiting,
    expectRenewal(on) { renewalExpected = on; },
  };
}
