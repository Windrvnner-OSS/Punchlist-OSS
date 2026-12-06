/**
 * The standalone host signing in with a ChatGPT account (#1739). A sign-in is one pending attempt: it shows its link,
 * and ends when the loopback callback arrives, when the person pastes the address their browser ended on (a machine
 * with no browser of its own), when it times out, or when a newer attempt replaces it. The session lives in memory
 * only, like a pasted key. The access token goes to the shared holder, and is renewed from the kept refresh token
 * when it runs out; a refresh the account refuses starts a new sign-in whose link shows in the status.
 */
import type { Credential, TokenHolder } from '../backend/signInToken';
import { SERVICE, type Control } from '../control';
import { chatgptSignIn, type ChatgptDeps } from './chatgptSignIn';
import { SIGN_IN_WAIT_MS } from './oauth';

export interface ChatgptHost {
  /** Replaces a pending attempt and reports whether the link is ready or sign-in has already succeeded. */
  start(): Promise<boolean>;
  /** finishes the pending sign-in with the address the browser ended on; false when it was not taken or failed */
  complete(address: string): Promise<boolean>;
  /** the pending sign-in's link, while there is one */
  link(): string | undefined;
  /** what is wrong with the last sign-in, in plain words, until a new one starts */
  problem(): string | undefined;
  /** renews the access token now, from the kept refresh token; does nothing when none is kept */
  renew(): Promise<void>;
  close(): void;
}

interface Attempt {
  controller: AbortController;
  link?: string;
  /** whether this attempt signed in; false when it failed or a newer one replaced it */
  done?: Promise<boolean>;
  submit?: (address: string) => boolean;
}

/** The host signs in with the account when the control file selects that service and switches single sign-on on. */
export const accountSignInOn = (c: Pick<Control, 'models' | 'signIn'>) =>
  c.models.service === 'chatgpt' && c.signIn.sso;

/** how long until just after a deadline; a timer holds at most about 24 days, and a later call asks again */
const waitUntil = (deadline: number) => Math.min(Math.max(deadline - Date.now(), 0) + 100, 2 ** 31 - 1);

/** a timer that renews just after the credential runs out; it never keeps the host alive */
function renewAt(credential: Credential, renew: () => void) {
  if (credential.expiresAt === undefined) return undefined;
  return setTimeout(renew, waitUntil(credential.expiresAt)).unref();
}

export function chatgptHost(deps: ChatgptDeps & { holder: TokenHolder }): ChatgptHost {
  let attempt: Attempt | undefined;
  let problem: string | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function use(credential: Credential) {
    deps.holder.set(credential.token, credential);
    clearTimeout(renewal);
    renewal = closed ? undefined : renewAt(credential, () => { void host.renew(); });
  }

  const host: ChatgptHost = {
    async start() {
      if (closed) return false;
      attempt?.controller.abort();
      const mine: Attempt = { controller: new AbortController() };
      attempt = mine;
      problem = undefined;
      let ready!: (linked: true) => void;
      const linked = new Promise<true>((resolve) => { ready = resolve; });
      const signal = AbortSignal.any([mine.controller.signal, AbortSignal.timeout(SIGN_IN_WAIT_MS)]);
      const done = mine.done = chatgptSignIn(deps, {
        signal,
        openBrowser: async (url) => {
          mine.link = url;
          ready(true);
        },
        pasted: (submit) => { mine.submit = submit; },
      }).then((credential) => {
        if (attempt !== mine) return false;
        attempt = undefined;
        if (signal.aborted) return false;
        use(credential);
        return true;
      }, () => {
        if (attempt !== mine) return false;
        attempt = undefined;
        problem = `Signing in to ${SERVICE} with the account did not work.`;
        // a failed renewal is asked for again by the next call, once the service answers
        if (deps.store.read()?.refreshToken) deps.holder.tryAgain();
        return false;
      });
      return Promise.race([linked, done]);
    },
    async complete(address) {
      const pending = attempt;
      if (!pending?.submit?.(address)) return false;
      return (await pending.done) === true;
    },
    link: () => attempt?.link,
    problem: () => problem,
    async renew() {
      // with no refresh token kept there is nothing to renew, and a sign-in waits for someone to ask for it
      if (!closed && !attempt && deps.store.read()?.refreshToken) await host.start();
    },
    close() {
      closed = true;
      clearTimeout(renewal);
      attempt?.controller.abort();
      attempt = undefined;
    },
  };
  return host;
}
