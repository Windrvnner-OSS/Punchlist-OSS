import { pastedKey } from '../backend/keyCheck';
import type { Credential, TokenHolder } from '../backend/signInToken';
import { control } from '../control';
import { errorChainText, failedWith, fail, invalid, ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';
import type { AccountHost } from './accountHost';
import { openSystemBrowser } from './openSystemBrowser';
import { SIGN_IN_WAIT_MS, type BrowserSignIn } from './oauth';

interface HostSignInOptions {
  holder: TokenHolder;
  validate(key: string): Promise<Result<void>>;
  apiKey?: boolean;
  account?: AccountHost;
  browserSignIn?: (io: BrowserSignIn) => Promise<Credential>;
  openBrowser?: BrowserSignIn['openBrowser'];
}

/** A token that ran out while its renewal is under way is still a sign-in: the app must not go read-only (#1739). */
const signedInOrRenewing = (holder: TokenHolder) => holder.signedIn() || holder.renewing();

/** A sign-in that did not work, with what the identity provider or the network said when there is something. */
const signInFailed = (error?: unknown) => {
  const said = error === undefined ? '' : `: ${errorChainText(error)}`;
  return fail({ kind: 'failed', message: `Single sign-on did not work${said || '.'}` });
};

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
  /** signs out of a key or a browser sign-in held in memory */
  function signOut(): Promise<Result<void>> {
    cancel();
    o.holder.clear();
    return Promise.resolve(ok(undefined));
  }
  return { cancel, close, signIn, signOut };
}

type HostSignIn = AiSignIn & { close(): void };

/** One credential per host. Pasted keys stay in memory, and providers opt into system-browser sign-in. */
export function hostSignIn(o: HostSignInOptions): HostSignIn {
  if (o.account) return accountSignIn(o, o.account);
  const { holder, apiKey = control.signIn.apiKey } = o;
  const account = browserAttempts(o);
  return {
    close: account.close,
    signIn: account.signIn,
    signOut: account.signOut,
    async status() {
      return ok({
        signedIn: signedInOrRenewing(holder), waiting: holder.waiting(), sso: !!o.browserSignIn, apiKey,
        revision: holder.revision(),
      });
    },
    paste: keyPaste(o, account.cancel),
  };
}

/** Signing in with an account: the link in the status, and the pasted address to finish (#1739). */
function accountSignIn(options: HostSignInOptions, account: AccountHost): HostSignIn {
  const { holder, apiKey = control.signIn.apiKey } = options;
  return {
    close: account.close,
    async status() {
      const link = account.link();
      const problem = account.problem();
      return ok({
        signedIn: signedInOrRenewing(holder), waiting: holder.waiting(), sso: true, apiKey, revision: holder.revision(),
        ...(link ? { link } : {}), ...(problem ? { problem } : {}),
      });
    },
    async signIn(connection) {
      if (connection?.aborted) return signInFailed();
      if (await account.start()) return ok(undefined);
      // the account's own problem says what the provider or the network said
      const problem = account.problem();
      return problem ? fail({ kind: 'failed', message: problem }) : signInFailed();
    },
    async complete(address) {
      return await account.complete(address) ? ok(undefined) : fail(invalid('That sign-in address was not accepted.'));
    },
    async signOut() {
      try {
        await account.signOut();
        return ok(undefined);
      } catch (error) {
        return failedWith('The saved sign-in could not be removed', error);
      }
    },
    paste: keyPaste(options, account.cancel),
  };
}

function keyPaste(options: HostSignInOptions, cancel: () => void | Promise<void>) {
  const { holder, validate, apiKey = control.signIn.apiKey } = options;
  return async (token: string) => {
    const key = await pastedKey(token, { apiKey, validate });
    if (!key.ok) return key;
    // The saved account sign-in goes first; if it stays, the key is not applied, so a restart cannot undo it.
    try {
      await cancel();
    } catch (error) {
      return failedWith('The saved sign-in could not be replaced', error);
    }
    holder.set(key.value);
    return ok(undefined);
  };
}
