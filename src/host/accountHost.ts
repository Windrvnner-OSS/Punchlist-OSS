/**
 * A configured account sign-in has one pending attempt at a time (#1739). It shows its link
 * and ends when the loopback callback arrives, when the person pastes the address their browser ended on (a machine
 * with no browser of its own), when it times out, or when a newer attempt replaces it. The session lives in memory
 * only, like a pasted key. The access token goes to the shared holder, and is renewed from the kept refresh token
 * when it runs out; a refresh the account refuses starts a new sign-in whose link shows in the status.
 */
import type { Credential, TokenHolder } from '../backend/signInToken';
import { control, SERVICE } from '../control';
import { SIGN_IN_WAIT_MS, type BrowserSignIn } from './oauth';

export interface AccountHost {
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
  cancel(): void;
  close(): void;
}

interface Attempt {
  controller: AbortController;
  link?: string;
  /** whether this attempt signed in; false when it failed or a newer one replaced it */
  done?: Promise<boolean>;
  started?: Promise<boolean>;
  submit?: (address: string) => boolean;
}

/** how long until just after a deadline; a timer holds at most about 24 days, and a later call asks again */
const waitUntil = (deadline: number) => Math.min(Math.max(deadline - Date.now(), 0) + 100, 2 ** 31 - 1);

/** a timer that renews just after the credential runs out; it never keeps the host alive */
function renewAt(credential: Credential, renew: () => void) {
  if (credential.expiresAt === undefined) return undefined;
  return setTimeout(renew, waitUntil(credential.expiresAt)).unref();
}

/** A renewal whose request can be sent again without asking the person to sign in (#1892). */
export class RefreshUnavailable extends Error {
  constructor() {
    super('The account sign-in service could not be reached.');
  }
}

export interface AccountFlow {
  signIn(io: BrowserSignIn): Promise<Credential>;
  hasRefresh(): boolean;
  forget(): void;
}

function openAttempt(
  mine: Attempt, flow: AccountFlow, deadline: AbortSignal,
  finish: (credential?: Credential, error?: unknown) => boolean,
) {
  let ready!: (linked: true) => void;
  const linked = new Promise<true>((resolve) => {
    ready = resolve;
  });
  const signal = AbortSignal.any([mine.controller.signal, deadline]);
  mine.done = flow.signIn({
    signal,
    openBrowser: async (url) => {
      mine.link = url;
      ready(true);
    },
    pasted: (submit) => {
      mine.submit = submit;
    },
  }).then((credential) => finish(signal.aborted ? undefined : credential),
    (error: unknown) => finish(undefined, error));
  mine.started = Promise.race([linked, mine.done]);
  return mine.started;
}

export function accountHost(
  holder: TokenHolder, flow: AccountFlow, deadline = () => AbortSignal.timeout(SIGN_IN_WAIT_MS),
): AccountHost {
  let attempt: Attempt | undefined;
  let problem: string | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  /** A temporary outage starts another renewal cycle without a new browser approval (#1892). */
  function retryRenewal() {
    // Waiting requests stay waiting: the refresh token is kept and the timer, not a new request, drives the retry.
    holder.expectRenewal(flow.hasRefresh());
    retry = setTimeout(() => {
      retry = undefined;
      void host.renew();
    }, control.timings.aiRetryWait).unref();
  }

  function finishAttempt(mine: Attempt, credential?: Credential, error?: unknown) {
    if (attempt !== mine) return false;
    attempt = undefined;
    if (!credential && error instanceof RefreshUnavailable) {
      retryRenewal();
      return false;
    }
    if (!credential) {
      problem = `Signing in to ${SERVICE} with the account did not work.`;
      holder.expectRenewal(false);
      // Release this attempt's callers, but allow a later call to ask for renewal again.
      holder.giveUp();
      holder.tryAgain();
      return false;
    }
    holder.set(credential.token, credential);
    holder.expectRenewal(!closed && flow.hasRefresh());
    clearTimeout(renewal);
    renewal = closed ? undefined : renewAt(credential, () => void host.renew());
    return true;
  }

  const host: AccountHost = {
    async start() {
      if (closed) return false;
      clearTimeout(retry);
      retry = undefined;
      // Do not interrupt a refresh exchange for another request to use the same rotating token.
      if (attempt?.started && !attempt.link && flow.hasRefresh()) return attempt.started;
      attempt?.controller.abort();
      const mine: Attempt = { controller: new AbortController() };
      attempt = mine;
      problem = undefined;
      return openAttempt(mine, flow, deadline(), (credential, error) => finishAttempt(mine, credential, error));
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
      if (!closed && !attempt && !retry && flow.hasRefresh()) await host.start();
    },
    cancel() {
      holder.expectRenewal(false);
      clearTimeout(renewal);
      clearTimeout(retry);
      retry = undefined;
      attempt?.controller.abort();
      attempt = undefined;
      problem = undefined;
      flow.forget();
    },
    close() {
      closed = true;
      host.cancel();
    },
  };
  return host;
}
