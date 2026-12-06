import { z } from 'zod';
import { control } from '../../control';
import { keyFailureMessage } from '../../domain/keyFailure';
import {
  fail, invalid, notFound, ok, rejected, settled, unavailable, type Failure, type Result,
} from '../../domain/result';
import type { AiSignIn, SignInStatus } from '../../ports';
import { defineAction } from '../action';

const missingSignIn = () => fail(notFound('Action is not available'));

// #1739: Provider diagnostics and credential-bearing metadata must not cross the catalog.
function safeSignIn<T>(run: () => Promise<Result<T>>, refusal: (error: Failure) => Result<never>) {
  return settled(async () => {
    const result = await run();
    return result.ok ? result : refusal(result.error);
  }, () => refusal({ kind: 'failed', message: '' }));
}

function statusProblem(sso: boolean, apiKey: boolean) {
  if (!sso) return {};
  return { problem: apiKey ? 'Single sign-on did not work. Use an API key.' : 'Single sign-on did not work.' };
}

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

function unreadableStatus(kind: Failure['kind']) {
  return fail({ kind, message: 'Sign-in status could not be read.' });
}

/** Sign-in status for the app itself: as `readSignIn`, plus the revision that tells it a key was replaced. */
export async function readSignInRevision(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  if (!signin) return missingSignIn();
  const result = await safeSignIn(() => signin.status(), ({ kind }) => unreadableStatus(kind));
  if (!result.ok) return result;
  const flags = signInFlags.safeParse(result.value);
  if (!flags.success) return unreadableStatus('failed');
  const { signedIn, waiting, sso, apiKey, revision, link } = flags.data;
  const problem = result.value.problem ? statusProblem(sso, apiKey) : {};
  return ok({ signedIn, waiting, sso, apiKey, revision, ...(link ? { link } : {}), ...problem });
}

/** Sign-in status for callers outside the app: the revision is the app's own business and is not passed on. */
export async function readSignIn(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  const result = await readSignInRevision(signin);
  if (!result.ok) return result;
  const { revision: _revision, ...status } = result.value;
  return ok(status);
}

function safeKeyFailure(error: Failure) {
  const { kind } = error;
  const reason = 'reason' in error ? error.reason : undefined;
  return fail({ kind, message: keyFailureMessage(kind, reason) });
}

async function pasteSignInKey(signin: AiSignIn | undefined, key: string): Promise<Result<void>> {
  if (!signin) return missingSignIn();
  if (!control.signIn.apiKey) return fail({ kind: 'failed', message: keyFailureMessage('failed', 'keyDisabled') });
  const result = await safeSignIn(() => signin.paste(key), safeKeyFailure);
  return result.ok ? ok(undefined) : result;
}

function ssoFailure(error: Failure) {
  if (error.kind === 'rejected' && error.reason === 'unavailable') {
    return unavailable('Single sign-on is not configured for this host.');
  }
  return fail({ kind: error.kind, message: 'Single sign-on did not work.' });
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
  const result = await safeSignIn(() => complete(address), () => fail({
    kind: 'invalid', message: 'That sign-in address was not accepted.',
  }));
  return result.ok ? ok(undefined) : result;
}

/** Signs out: the credential in use and any saved account sign-in go (#1739). */
async function signOutOfService(signin: AiSignIn | undefined): Promise<Result<void>> {
  if (!signin?.signOut) return missingSignIn();
  const signOut = signin.signOut.bind(signin);
  const result = await safeSignIn(signOut, (error) => fail({ kind: error.kind, message: 'Signing out did not work.' }));
  return result.ok ? ok(undefined) : result;
}

export const SignIn = defineAction({
  name: 'SignIn',
  description: 'Sign in, sign out or read sign-in status. Example: { "status": true }.',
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
