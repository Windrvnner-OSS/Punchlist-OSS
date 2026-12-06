import { SERVICE } from '../control';
import { errorText, fail } from '../domain/result';
import { TOO_LONG_ASK, TOO_LONG_REPLY } from './limits';

// a search out of calls says so; signed out, it says that rather than blame the service
const shortFailure = (e: unknown, what: string) => {
  const code = (e as { code?: string })?.code;
  if (code === 'unreachable') {
    const signedOut = (e as { signedOut?: boolean }).signedOut;
    const message = signedOut ? (e as Error).message : `${SERVICE} could not be reached.`;
    return { kind: 'unreachable' as const, message };
  }
  const message = code === 'spent' ? (e as Error).message.replace(/\.$/, '')
    : code === 'cutoff' ? TOO_LONG_REPLY : code === 'toolong' ? TOO_LONG_ASK : what;
  return { kind: 'failed' as const, message };
};

/** The short failure above, with what the service itself said kept beside it: a failure is never blind. */
export const failure = (e: unknown, what: string) => {
  const short = shortFailure(e, what);
  const cause = errorText(e);
  return fail<never>(cause === short.message ? short : { ...short, cause });
};
