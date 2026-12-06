import { pastedKey } from '../backend/keyCheck';
import type { Credential, TokenHolder } from '../backend/signInToken';
import { control } from '../control';
import { fail, invalid, ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';
import type { ChatgptHost } from './chatgptHostSignIn';
import { openSystemBrowser } from './openSystemBrowser';
import { SIGN_IN_WAIT_MS, type BrowserSignIn } from './oauth';

interface HostSignInOptions {
  holder: TokenHolder;
  validate(key: string): Promise<Result<void>>;
  apiKey?: boolean;
  chatgpt?: ChatgptHost;
  browserSignIn?: (io: BrowserSignIn) => Promise<Credential>;
  openBrowser?: BrowserSignIn['openBrowser'];
}

const signInFailed = () => fail({ kind: 'failed', message: 'Single sign-on did not work.' });

function browserAttempts(o: HostSignInOptions) {
  let active: { controller: AbortController; result: Promise<Result<void>> } | undefined;
  let closed = false;

  function cancel() {
    active?.controller.abort();
    active = undefined;
  }

  function signIn(peer?: AbortSignal): Promise<Result<void>> {
    const { browserSignIn, openBrowser = openSystemBrowser } = o;
    if (!browserSignIn) return Promise.resolve(unavailable('Single sign-on is not configured for this host.'));
    if (closed || peer?.aborted) return Promise.resolve(signInFailed());
    if (active) return active.result;
    const controller = new AbortController();
    // The system browser cannot report when somebody closes the tab (#1739).
    const signals = [controller.signal, AbortSignal.timeout(SIGN_IN_WAIT_MS)];
    if (peer) signals.push(peer);
    const signal = AbortSignal.any(signals);
    const result = Promise.resolve().then(() => browserSignIn({ signal, openBrowser })).then((credential) => {
      if (signal.aborted) return signInFailed();
      o.holder.set(credential.token, credential);
      return ok(undefined);
    }).catch(signInFailed).finally(() => {
      if (active?.controller === controller) active = undefined;
    });
    active = { controller, result };
    return result;
  }

  function close() {
    closed = true;
    cancel();
  }
  return { cancel, close, signIn };
}

type HostSignIn = AiSignIn & { close(): void };

/** One credential per host. Pasted keys stay in memory, and providers opt into system-browser sign-in. */
export function hostSignIn(o: HostSignInOptions): HostSignIn {
  if (o.chatgpt) return accountSignIn(o.holder, o.chatgpt);
  const { holder, validate, apiKey = control.signIn.apiKey } = o;
  const account = browserAttempts(o);
  return {
    close: account.close,
    signIn: account.signIn,
    async status() {
      return ok({
        signedIn: holder.signedIn(), waiting: holder.waiting(), sso: !!o.browserSignIn, apiKey,
        revision: holder.revision(),
      });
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

/** Signing in with the ChatGPT account: the link in the status, and the pasted address to finish (#1739). */
function accountSignIn(holder: TokenHolder, chatgpt: ChatgptHost): HostSignIn {
  return {
    close: chatgpt.close,
    async status() {
      const link = chatgpt.link();
      const problem = chatgpt.problem();
      return ok({
        signedIn: holder.signedIn(), waiting: holder.waiting(), sso: true, apiKey: false,
        revision: holder.revision(),
        ...(link ? { link } : {}), ...(problem ? { problem } : {}),
      });
    },
    async signIn(connection) {
      if (connection?.aborted) return signInFailed();
      return await chatgpt.start() ? ok(undefined) : signInFailed();
    },
    async complete(address) {
      return await chatgpt.complete(address) ? ok(undefined) : fail(invalid('That sign-in address was not accepted.'));
    },
    async paste() {
      return fail(invalid('This service signs in with the account, not a key.'));
    },
  };
}
