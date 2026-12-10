import { z } from 'zod';
import { control } from '../../control';
import { withoutSecrets } from '../../domain/errors';
import { signInAddressSecrets } from '../../domain/signInAddress';
import { keyFailureMessage } from '../../domain/keyFailure';
import {
  errorText, fail, failureText, invalid, notFound, ok, rejected, settled, unavailable, type Failure, type Result,
} from '../../domain/result';
import type { AiSignIn, SignInStatus } from '../../ports';
import { defineAction } from '../action';

const missingSignIn = () => fail(notFound('Action is not available'));

// A sign-in failure keeps what the provider or the network said (Decision: No error is thrown away). The sign-in
// code removes the secrets a request sent from that text where the error is built, so nothing is cut out here.
function safeSignIn<T>(run: () => Promise<Result<T>>, refusal: (error: Failure) => Result<never>) {
  return settled(async () => {
    const result = await run();
    return result.ok ? result : refusal(result.error);
  }, (error) => refusal({ kind: 'failed', message: errorText(error) }));
}

/** the problem the host reports for the last sign-in, with a hint when a key can be used instead */
function statusProblem(problem: string, sso: boolean, apiKey: boolean) {
  if (!sso) return {};
  const sentence = /[.!?]$/.test(problem) ? problem : `${problem}.`;
  return { problem: apiKey ? `${sentence} Use an API key.` : problem };
}

/** a failure's words with what the service said beside them, or the fixed words when it said nothing */
const saying = (error: Failure, fixed: string) => (error.message ? failureText(error as never) : fixed);

// #1739: Validate the public flags without returning unexpected fields or data in a parse error.
const signInFlags = z.object({
  signedIn: z.boolean(),
  waiting: z.boolean(),
  sso: z.boolean(),
  apiKey: z.boolean(),
  revision: z.number().int().optional(),
  // #1739: Only a web address is passed on, so a bad adapter value never reaches a caller as a link.
  link: z.url({ protocol: /^https$/ }).optional().catch(undefined),
});

function unreadableStatus(error: Failure) {
  return fail({ kind: error.kind, message: saying(error, 'Sign-in status could not be read.') });
}

/** Sign-in status for the app itself: as `readSignIn`, plus the revision that tells it a key was replaced. */
export async function readSignInRevision(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  if (!signin) return missingSignIn();
  const result = await safeSignIn(() => signin.status(), unreadableStatus);
  if (!result.ok) return result;
  const flags = signInFlags.safeParse(result.value);
  // a status of the wrong shape is the adapter's fault, not a service's words: it is never echoed
  if (!flags.success) return unreadableStatus({ kind: 'failed', message: '' });
  const { signedIn, waiting, sso, apiKey, revision, link } = flags.data;
  const problem = result.value.problem ? statusProblem(result.value.problem, sso, apiKey) : {};
  return ok({ signedIn, waiting, sso, apiKey, revision, ...(link ? { link } : {}), ...problem });
}

/** Sign-in status for callers outside the app: the revision is the app's own business and is not passed on. */
export async function readSignIn(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  const result = await readSignInRevision(signin);
  if (!result.ok) return result;
  const { revision: _revision, ...status } = result.value;
  return ok(status);
}

/** A key failure in fixed words, with what the service said beside them and the key removed from it. */
const safeKeyFailure = (key: string) => (error: Failure) => {
  const { kind } = error;
  const reason = 'reason' in error ? error.reason : undefined;
  if (error.kind === 'unreachable' && error.reason === 'quota') {
    const message = keyFailureMessage(kind, reason, withoutSecrets(error.message, [key]));
    return fail({ ...error, message, ...(error.cause ? { cause: withoutSecrets(error.cause, [key]) } : {}) });
  }
  const message = keyFailureMessage(kind, reason);
  const said = 'cause' in error && error.cause ? error.cause : error.message === message ? '' : error.message;
  return fail({ kind, message, ...(said ? { cause: withoutSecrets(said, [key]) } : {}) } as Failure);
};

async function pasteSignInKey(signin: AiSignIn | undefined, key: string): Promise<Result<void>> {
  if (!signin) return missingSignIn();
  if (!control.signIn.apiKey) return fail({ kind: 'failed', message: keyFailureMessage('failed', 'keyDisabled') });
  const result = await safeSignIn(() => signin.paste(key), safeKeyFailure(key));
  return result.ok ? ok(undefined) : result;
}

function ssoFailure(error: Failure) {
  if (error.kind === 'rejected' && error.reason === 'unavailable') {
    return unavailable('Single sign-on is not configured for this host.');
  }
  return fail({ kind: error.kind, message: saying(error, 'Single sign-on did not work.') });
}

async function startSignInSso(signin: AiSignIn | undefined, connection?: AbortSignal): Promise<Result<void>> {
  if (!signin) return missingSignIn();
  const result = await safeSignIn(() => signin.signIn(connection), ssoFailure);
  return result.ok ? ok(undefined) : result;
}

/** Finishes a sign-in that waits for the person, with the address their browser ended on (#1739). */
async function finishSignIn(signin: AiSignIn | undefined, address: string): Promise<Result<void>> {
  if (!signin?.complete) return missingSignIn();
  const complete = signin.complete.bind(signin);
  const secrets = signInAddressSecrets(address);
  const result = await safeSignIn(() => complete(address), (error) => fail({
    kind: 'invalid', message: withoutSecrets(saying(error, 'That sign-in address was not accepted.'), secrets),
  }));
  return result.ok ? ok(undefined) : result;
}

/** Signs out: the credential in use and any saved account sign-in go (#1739). */
async function signOutOfService(signin: AiSignIn | undefined): Promise<Result<void>> {
  if (!signin?.signOut) return missingSignIn();
  const signOut = signin.signOut.bind(signin);
  const result = await safeSignIn(signOut, (error) => fail({
    kind: error.kind, message: saying(error, 'Signing out did not work.'),
  }));
  return result.ok ? ok(undefined) : result;
}

export const SignIn = defineAction({
  name: 'SignIn',
  description: 'Sign in, sign out or read sign-in status.',
  confirms: false,
  // #1739: Unknown property names can also contain a pasted key. Never include them in a parse failure.
  input: z.strictObject({
    key: z.string('The key must be a string.').optional().describe('The API key supplied through hidden input'),
    sso: z.literal(true).optional().describe('Start single sign-on'),
    status: z.literal(true).optional().describe('Read the current sign-in status'),
    callback: z.string('The address must be a string.').min(1).optional()
      .describe('The address the browser ended on after approving the sign-in, supplied through hidden input'),
    logout: z.literal(true).optional().describe('Sign out and remove the saved account sign-in'),
  }, { error: 'Invalid sign-in input.' }),
  async run(store, { key, sso, status, callback, logout }, _mode, connection) {
    const { signin } = store.services;
    const choices = [key, sso, status, callback, logout].filter((value) => value !== undefined);
    if (choices.length !== 1) return fail(invalid('Pass exactly one of key, sso, status, callback, or logout.'));
    if (status) return readSignIn(signin);
    if (logout) {
      const signedOut = await signOutOfService(signin);
      if (!signedOut.ok) return signedOut;
      await store.settleSignIn();
      return readSignIn(signin);
    }
    const result = callback !== undefined ? await finishSignIn(signin, callback)
      : key !== undefined ? await pasteSignInKey(signin, key) : await startSignInSso(signin, connection);
    if (!result.ok) return result;
    const stillReadOnly = await store.settleSignIn();
    // A pending account attempt may still await browser approval. A completed key or callback should be ready.
    if (key !== undefined && stillReadOnly) {
      return fail(rejected('The key was accepted, but the session did not load. Try again in a moment'));
    }
    if (callback !== undefined && stillReadOnly) {
      return fail(rejected('Sign-in was accepted, but the session did not load. Try again in a moment.'));
    }
    return readSignIn(signin);
  },
});
