import { pastedKey } from '../backend/keyCheck';
import type { Credential, TokenHolder } from '../backend/signInToken';
import { control } from '../control';
import { fail, ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';
import { openSystemBrowser } from './openSystemBrowser';
import type { BrowserSignIn } from './oauth';

interface HostSignInOptions {
  holder: TokenHolder;
  validate(key: string): Promise<Result<void>>;
  apiKey?: boolean;
  browserSignIn?: (io: BrowserSignIn) => Promise<Credential>;
  openBrowser?: BrowserSignIn['openBrowser'];
  renew?: (signal: AbortSignal) => Promise<Credential | undefined>;
}

// The system browser cannot report when somebody closes the tab (#1739).
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const signInFailed = () => fail({ kind: 'failed', message: 'Single sign-on did not work.' });

function accountAttempts(o: HostSignInOptions) {
  let active: { controller: AbortController; result: Promise<Result<void>>; kind: 'login' | 'renewal' } | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const cancel = () => {
    clearTimeout(expiry);
    active?.controller.abort();
    active = undefined;
  };
  const restore = () => o.renew ? attempt('renewal', o.renew) : Promise.resolve(ok(undefined));

  function accept(credential: Credential) {
    o.holder.set(credential.token, credential);
    clearTimeout(expiry);
    if (!o.renew || credential.expiresAt === undefined) return;
    scheduleRenewal(credential.expiresAt);
  }

  function scheduleRenewal(expiresAt: number) {
    const delay = Math.min(Math.max(expiresAt - Date.now(), 0) + 100, 2 ** 31 - 1);
    expiry = setTimeout(() => {
      if (expiresAt > Date.now()) scheduleRenewal(expiresAt);
      else if (!o.holder.signedIn()) void restore();
    }, delay);
    expiry.unref();
  }

  function attempt(
    kind: 'login' | 'renewal', use: (signal: AbortSignal) => Promise<Credential | undefined>, peer?: AbortSignal,
  ): Promise<Result<void>> {
    if (closed || peer?.aborted) return Promise.resolve(signInFailed());
    if (active) return active.result;
    const controller = new AbortController();
    const signals = [controller.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)];
    if (peer) signals.push(peer);
    const signal = AbortSignal.any(signals);
    const result = Promise.resolve().then(() => use(signal)).then((credential) => {
      if (signal.aborted) return signInFailed();
      if (credential) accept(credential);
      return ok(undefined);
    }).catch(signInFailed).finally(() => {
      if (active?.controller === controller) active = undefined;
    });
    active = { controller, result, kind };
    return result;
  }

  async function signIn(peer?: AbortSignal) {
    const { browserSignIn, openBrowser = openSystemBrowser } = o;
    if (!browserSignIn) return unavailable('Single sign-on is not configured for this host.');
    // A silent renew that found no usable session must not swallow a concurrent explicit sign-in.
    const previous = active;
    if (previous?.kind === 'login') return previous.result;
    if (previous && (await previous.result).ok && o.holder.signedIn()) return previous.result;
    return attempt('login', (signal) => browserSignIn({ signal, openBrowser }), peer);
  }
  function close() {
    closed = true;
    cancel();
  }
  return { cancel, close, restore, signIn };
}

/** One credential per host. Pasted keys stay in memory, and providers opt into system-browser sign-in. */
export function hostSignIn(o: HostSignInOptions): AiSignIn & {
  close(): void; restore(): Promise<Result<void>>;
} {
  const { holder, validate, apiKey = control.signIn.apiKey } = o;
  const account = accountAttempts(o);
  return {
    close: account.close,
    restore: account.restore,
    signIn: account.signIn,
    async status() {
      return ok({ signedIn: holder.signedIn(), sso: !!o.browserSignIn, apiKey, revision: holder.revision() });
    },
    async paste(token) {
      const key = await pastedKey(token, { apiKey, validate });
      if (!key.ok) return key;
      account.cancel();
      holder.set(key.value);
      return ok(undefined);
    },
  };
}
