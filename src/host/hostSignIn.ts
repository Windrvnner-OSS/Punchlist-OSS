import { pastedKey } from '../backend/keyCheck';
import type { TokenHolder } from '../backend/signInToken';
import { control } from '../control';
import { ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';

interface HostSignInOptions {
  holder: TokenHolder;
  validate(key: string): Promise<Result<void>>;
  desktop?: AiSignIn;
}

/** Keep headless sign-in in memory, or use the desktop's existing session and encrypted storage. */
export function hostSignIn({ holder, validate, desktop }: HostSignInOptions): AiSignIn {
  if (desktop) return desktop;
  const { apiKey } = control.signIn;
  return {
    async status() {
      return ok({ signedIn: holder.signedIn(), sso: false, apiKey, revision: holder.revision() });
    },
    async signIn() {
      return unavailable('Single sign-on needs the desktop app.');
    },
    async paste(token) {
      const key = await pastedKey(token, { apiKey, validate });
      if (!key.ok) return key;
      holder.set(key.value);
      return ok(undefined);
    },
  };
}
