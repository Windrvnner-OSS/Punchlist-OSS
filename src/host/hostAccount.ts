import type { TokenHolder } from '../backend/signInToken';
import { accountSignInOn, control, northAccountSignIn, type Control } from '../control';
import { accountHost } from './accountHost';
import { chatgptHost } from './chatgptHostSignIn';
import { memorySession } from './chatgptSession';
import { northSignIn } from './northSignIn';
import { providerSignIn } from './providerSignIn';

/** Only real, SSO-enabled hosts get system-browser sign-in. Account sign-in is handled separately (#1875). */
export function hostAccount(real: boolean, config: Control = control) {
  if (!real || !config.signIn.sso || accountSignInOn(config)) return {};
  return { browserSignIn: providerSignIn(config) };
}

export function configuredAccount(
  real: boolean, config: Control, holder: TokenHolder,
  options: { fetch?: typeof fetch; deadline?: () => AbortSignal } = {},
) {
  if (!real || !accountSignInOn(config)) return undefined;
  if (!northAccountSignIn(config)) return chatgptHost({ holder, store: memorySession() });
  return accountHost(holder, northSignIn({
    origin: config.models.address, clientId: config.signIn.clientId, fetch: options.fetch,
  }), options.deadline);
}
