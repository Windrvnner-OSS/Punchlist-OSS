import { keyFailureMessage } from '../domain/keyFailure';
import { fail, ok, type Result } from '../domain/result';
import type { SignInToken } from './signInToken';

type KeyProbe = (token: SignInToken) => { checkSignIn?(): Promise<void> };

/** Check on a token of its own, so a refusal never touches the key in use. */
export async function checkKey(key: string, probe?: KeyProbe, waitMs = 20_000) {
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
    if (!service?.checkSignIn) return 'ok';
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('No answer'), { code: 'unreachable' })), waitMs);
    });
    await Promise.race([service.checkSignIn(), late]);
    return refused ? 'refused' : 'ok';
  } catch (error) {
    if (refused || (error as { refusedKey?: boolean } | null)?.refusedKey) return 'refused';
    return (error as { code?: string } | null)?.code === 'unreachable' ? 'unreachable' : 'unchecked';
  } finally {
    clearTimeout(timer);
  }
}

export async function validateKey(key: string, probe?: KeyProbe): Promise<Result<void>> {
  const result = await checkKey(key, probe);
  if (result === 'refused') return fail({ kind: 'invalid', message: keyFailureMessage('invalid') });
  if (result === 'unreachable') return fail({ kind: 'unreachable', message: keyFailureMessage('unreachable') });
  if (result === 'unchecked') {
    const reason = 'keyUnchecked';
    return fail({ kind: 'unreachable', reason, message: keyFailureMessage('unreachable', reason) });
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
