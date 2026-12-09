/**
 * A configured account sign-in has one pending attempt at a time (#1739). It shows its link
 * and ends when the loopback callback arrives, when the person pastes the address their browser ended on (a machine
 * with no browser of its own), when it times out, or when a newer attempt replaces it. The ChatGPT session is saved
 * on this PC (./chatgptSession.ts) and North's lives in memory only. The access token goes to the shared holder,
 * and is renewed from the kept refresh token when it runs out; a refresh the account refuses starts a new sign-in
 * whose link shows in the status.
 */
import type { Credential, TokenHolder } from '../backend/signInToken';
import { control, SERVICE } from '../control';
import { errorChainText } from '../domain/result';
import { noted } from '../ports/errorNotes';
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
  /** stops any attempt and drops the saved refresh token; rejects when the saved sign-in could not be removed */
  cancel(): Promise<void>;
  /** signs out: as `cancel`, and the access token goes too */
  signOut(): Promise<void>;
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
  /** `cause` is what the network or the service said, kept so the retry never hides it */
  constructor(cause?: unknown) {
    super('The account sign-in service could not be reached.', cause === undefined ? {} : { cause });
  }
}

export interface AccountFlow {
  signIn(io: BrowserSignIn): Promise<Credential>;
  hasRefresh(): boolean;
  forget(): void | Promise<void>;
}

function openAttempt(
  mine: Attempt, flow: AccountFlow, deadline: AbortSignal,
  finish: (credential?: Credential, error?: unknown) => boolean, onLink: () => void,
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
      onLink();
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
  return new Account(holder, flow, deadline);
}

class Account implements AccountHost {
  private attempt: Attempt | undefined;
  private failure: string | undefined;
  private renewal: ReturnType<typeof setTimeout> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** the credential last signed in or renewed, so its renewal can be set again */
  private credential: Credential | undefined;

  constructor(
    private readonly holder: TokenHolder,
    private readonly flow: AccountFlow,
    private readonly deadline: () => AbortSignal,
  ) {
    // A sign-in saved on this PC is renewed at start: until then the person is signed in, not signed out.
    holder.expectRenewal(flow.hasRefresh());
  }

  /** A temporary outage starts another renewal cycle without a new browser approval (#1892). */
  private retryRenewal() {
    // Waiting requests stay waiting: the refresh token is kept and the timer, not a new request, drives the retry.
    this.holder.expectRenewal(this.flow.hasRefresh());
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.renew();
    }, control.timings.aiRetryWait).unref();
  }

  /**
   * A browser approval shows once a spent refresh token is removed: renewal is expected only while one is kept.
   * Requests waiting for the renewal, the session load at start among them, fail as signed out so startup completes
   * read-only and the link can be shown.
   */
  private approvalNeeded() {
    const renewable = this.flow.hasRefresh();
    this.holder.expectRenewal(renewable);
    if (renewable) return;
    this.holder.giveUp();
    this.holder.tryAgain();
  }

  private finishAttempt(mine: Attempt, credential?: Credential, error?: unknown) {
    if (this.attempt !== mine) return false;
    this.attempt = undefined;
    if (!credential && error instanceof RefreshUnavailable) {
      noted(error, 'The account sign-in renewal will be tried again');
      this.retryRenewal();
      return false;
    }
    if (!credential) {
      // what the provider or the network said stays in the failure; a refused request's text has no secrets in it
      this.failure = `Signing in to ${SERVICE} with the account did not work: ${errorChainText(error)}`;
      this.holder.expectRenewal(false);
      // Release this attempt's callers, but allow a later call to ask for renewal again.
      this.holder.giveUp();
      this.holder.tryAgain();
      return false;
    }
    this.credential = credential;
    // An attempt that showed no link renewed the sign-in held; only a browser approval is a new sign-in.
    this.holder.set(credential.token, { ...credential, renewed: mine.link === undefined });
    this.holder.expectRenewal(!this.closed && this.flow.hasRefresh());
    clearTimeout(this.renewal);
    this.renewal = this.closed ? undefined : renewAt(credential, () => void this.renew());
    return true;
  }

  start = async () => {
    if (this.closed) return false;
    clearTimeout(this.retry);
    this.retry = undefined;
    // Do not interrupt a refresh exchange for another request to use the same rotating token.
    if (this.attempt?.started && !this.attempt.link && this.flow.hasRefresh()) return this.attempt.started;
    this.attempt?.controller.abort();
    const mine: Attempt = { controller: new AbortController() };
    this.attempt = mine;
    this.failure = undefined;
    const finish = (credential?: Credential, error?: unknown) => this.finishAttempt(mine, credential, error);
    const onLink = () => this.approvalNeeded();
    return openAttempt(mine, this.flow, this.deadline(), finish, onLink);
  };

  complete = async (address: string) => {
    const pending = this.attempt;
    if (!pending?.submit?.(address)) return false;
    return (await pending.done) === true;
  };

  link = () => this.attempt?.link;

  problem = () => this.failure;

  renew = async () => {
    // with no refresh token kept there is nothing to renew, and a sign-in waits for someone to ask for it
    if (!this.closed && !this.attempt && !this.retry && this.flow.hasRefresh()) await this.start();
  };

  /** stops renewals and any pending attempt; the saved sign-in stays */
  private stop() {
    this.holder.expectRenewal(false);
    clearTimeout(this.renewal);
    clearTimeout(this.retry);
    this.retry = undefined;
    this.attempt?.controller.abort();
    this.attempt = undefined;
    this.failure = undefined;
  }

  /**
   * Stops first, so a pending browser attempt does not hold the session's turn. When the saved sign-in cannot be
   * removed, the account in use goes on renewing.
   */
  cancel = async () => {
    this.stop();
    try {
      await this.flow.forget();
    } catch (error) {
      this.resumeRenewal();
      throw error;
    }
  };

  private resumeRenewal() {
    if (this.closed) return;
    this.holder.expectRenewal(this.flow.hasRefresh());
    if (this.credential) this.renewal = renewAt(this.credential, () => void this.renew());
    // the first renewal was stopped before it landed: start it again
    else void this.renew();
  }

  signOut = async () => {
    await this.cancel();
    this.credential = undefined;
    this.holder.clear();
  };

  /** The host stops: the saved sign-in stays for the next run. */
  close = () => {
    this.closed = true;
    this.stop();
  };
}
