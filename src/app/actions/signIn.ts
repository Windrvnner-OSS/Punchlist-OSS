import { z } from 'zod';
import { control, SERVICE } from '../../control';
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
  firstSetup: z.boolean().optional(),
  sso: z.boolean(),
  apiKey: z.boolean(),
  revision: z.number().int().optional(),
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
  const { signedIn, firstSetup, sso, apiKey, revision } = flags.data;
  const problem = result.value.problem ? statusProblem(sso, apiKey) : {};
  return ok({ signedIn, firstSetup, sso, apiKey, revision, ...problem });
}

/** Sign-in status for callers outside the app: the revision is the app's own business and is not passed on. */
export async function readSignIn(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  const result = await readSignInRevision(signin);
  if (!result.ok) return result;
  const { revision: _revision, ...status } = result.value;
  return ok(status);
}

function keyFailure(kind: Failure['kind']) {
  if (kind === 'invalid') return `${SERVICE} didn’t accept that key.`;
  if (kind === 'unreachable') return `${SERVICE} can’t be reached.`;
  return `${SERVICE} couldn’t check that key.`;
}

async function pasteSignInKey(signin: AiSignIn | undefined, key: string): Promise<Result<void>> {
  if (!signin) return missingSignIn();
  if (!control.signIn.apiKey) return fail({ kind: 'failed', message: 'Signing in with an API key is turned off.' });
  const result = await safeSignIn(() => signin.paste(key), ({ kind }) => fail({ kind, message: keyFailure(kind) }));
  return result.ok ? ok(undefined) : result;
}

function ssoFailure(error: Failure) {
  if (error.kind === 'rejected' && error.reason === 'unavailable') {
    return unavailable('Single sign-on needs the desktop app.');
  }
  return fail({ kind: error.kind, message: 'Single sign-on did not work.' });
}

async function startSignInSso(signin: AiSignIn | undefined): Promise<Result<void>> {
  if (!signin) return missingSignIn();
  const result = await safeSignIn(() => signin.signIn(), ssoFailure);
  return result.ok ? ok(undefined) : result;
}

export const SignIn = defineAction({
  name: 'SignIn',
  description: 'Sign in or read sign-in status. Example: { "status": true }.',
  confirms: false,
  // #1739: Unknown property names can also contain a pasted key. Never include them in a parse failure.
  input: z.strictObject({
    key: z.string('The key must be a string.').optional().describe('The API key supplied through hidden input'),
    sso: z.literal(true).optional().describe('Start single sign-on'),
    status: z.literal(true).optional().describe('Read the current sign-in status'),
  }, { error: 'Invalid sign-in input.' }),
  async run(store, { key, sso, status }) {
    const { signin } = store.services;
    const choices = [key, sso, status].filter((value) => value !== undefined);
    if (choices.length !== 1) return fail(invalid('Pass exactly one of key, sso, or status.'));
    if (status) return readSignIn(signin);
    const result = key !== undefined ? await pasteSignInKey(signin, key) : await startSignInSso(signin);
    if (!result.ok) return result;
    const stillReadOnly = await store.settleSignIn();
    // single sign-on is finished in the browser, so only a key that was just accepted must show a session
    if (key !== undefined && stillReadOnly) {
      return fail(rejected('The key was accepted, but the session did not load. Try again in a moment'));
    }
    return readSignIn(signin);
  },
});
