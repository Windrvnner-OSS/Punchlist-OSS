import { keyFailureMessage } from '../domain/keyFailure';
import { failureDetails } from '../domain/failureDetails';
import { serviceWords, fail, ok, type Result } from '../domain/result';
import { quotaFailure } from './aiFailure';
import { redactedCause } from './requestDiagnostics';
import type { SignInToken } from './signInToken';

type KeyProbe = (token: SignInToken) => { checkSignIn?(): Promise<void> };

type KeyCheck = { result: 'ok' | 'refused' | 'unreachable' | 'unchecked'; error?: unknown };

/** Check on a token of its own, so a refusal never touches the key in use. */
export async function checkKey(key: string, probe?: KeyProbe, waitMs = 20_000) {
  return (await checkedKey(key, probe, waitMs)).result;
}

/** The check's result, with the error it met when it could not confirm the key (Decision: No error is thrown away). */
async function checkedKey(key: string, probe?: KeyProbe, waitMs = 20_000): Promise<KeyCheck> {
  let refused = false;
  const token: SignInToken = {
    async get() {
      if (refused) throw new Error('Refused key');
      return key;
    },
    refused() {
      refused = true;
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const service = probe?.(token);
    if (!service?.checkSignIn) return { result: 'ok' };
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('No answer'), { code: 'unreachable' })), waitMs);
    });
    await Promise.race([service.checkSignIn(), late]);
    return { result: refused ? 'refused' : 'ok' };
  } catch (error) {
    if (refused || (error as { refusedKey?: boolean } | null)?.refusedKey) return { result: 'refused', error };
    return { result: (error as { code?: string } | null)?.code === 'unreachable' ? 'unreachable' : 'unchecked', error };
  } finally {
    clearTimeout(timer);
  }
}

export async function validateKey(key: string, probe?: KeyProbe): Promise<Result<void>> {
  const checked = await checkedKey(key, probe);
  const { result } = checked;
  // what the service said stays beside the short message, with the key removed in case the service echoed it
  const error = redactedCause(checked.error, [key]);
  const said = error === undefined ? {} : { ...failureDetails(error), cause: serviceWords(error) };
  if (result === 'refused') return fail({ kind: 'invalid', message: keyFailureMessage('invalid'), ...said });
  if (result === 'unreachable') {
    const quota = quotaFailure(error);
    if (quota) {
      const message = keyFailureMessage(quota.kind, quota.reason, quota.message);
      return fail({ ...quota, message, ...said });
    }
    return fail({ kind: 'unreachable', message: keyFailureMessage('unreachable'), ...said });
  }
  if (result === 'unchecked') {
    const reason = 'keyUnchecked';
    return fail({ kind: 'unreachable', reason, message: keyFailureMessage('unreachable', reason), ...said });
  }
  return ok(undefined);
}

interface PasteOptions {
  apiKey: boolean;
  validate(key: string): Promise<Result<void>>;
}

export async function pastedKey(token: string, options: PasteOptions): Promise<Result<string>> {
  if (!options.apiKey) {
    return fail({ kind: 'failed', reason: 'keyDisabled', message: keyFailureMessage('failed', 'keyDisabled') });
  }
  const key = typeof token === 'string' ? token.trim() : '';
  if (!key || /[^\x21-\x7e]/.test(key)) {
    return fail({ kind: 'invalid', reason: 'malformedKey', message: keyFailureMessage('invalid', 'malformedKey') });
  }
  const checked = await options.validate(key);
  return checked.ok ? ok(key) : checked;
}
