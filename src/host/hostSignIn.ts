import { pastedKey } from '../backend/keyCheck';
import type { TokenHolder } from '../backend/signInToken';
import { control } from '../control';
import { fail, invalid, ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';
import type { ChatgptHost } from './chatgptHostSignIn';

interface HostSignInOptions {
  holder: TokenHolder;
  validate(key: string): Promise<Result<void>>;
  desktop?: AiSignIn;
  /** the account sign-in, for models.service 'chatgpt' (#1739) */
  chatgpt?: ChatgptHost;
}

/** Keep headless sign-in in memory, or use the desktop's existing session and encrypted storage. */
export function hostSignIn({ holder, validate, desktop, chatgpt }: HostSignInOptions): AiSignIn {
  if (desktop) return desktop;
  if (chatgpt) return accountSignIn(holder, chatgpt);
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

/** Signing in with the ChatGPT account: the link in the status, and the pasted address to finish (#1739). */
function accountSignIn(holder: TokenHolder, chatgpt: ChatgptHost): AiSignIn {
  return {
    async status() {
      const link = chatgpt.link();
      const problem = chatgpt.problem();
      return ok({
        signedIn: holder.signedIn(), sso: true, apiKey: false, revision: holder.revision(),
        ...(link ? { link } : {}), ...(problem ? { problem } : {}),
      });
    },
    async signIn() {
      await chatgpt.start();
      return ok(undefined);
    },
    async complete(address) {
      return await chatgpt.complete(address) ? ok(undefined) : fail(invalid('That sign-in address was not accepted.'));
    },
    async paste() {
      return fail(invalid('This service signs in with the account, not a key.'));
    },
  };
}
