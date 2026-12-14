import type { TokenHolder } from '../backend/signInToken';
import { accountSignInOn, control, type Control } from '../control';
import { accountHost } from './accountHost';
import { chatgptHost } from './chatgptHostSignIn';
import type { SessionStore } from './chatgptSession';
import { northSignIn } from './northSignIn';
import { providerSignIn } from './providerSignIn';
import { vertexSignIn } from './vertexSignIn';

/**
 * Only real, SSO-enabled hosts get system-browser sign-in. Account sign-in (ChatGPT, North, Vertex AI) is handled
 * separately (#1875).
 */
export function hostAccount(real: boolean, config: Control = control) {
  if (!real || !config.signIn.sso || accountSignInOn(config)) return {};
  return { browserSignIn: providerSignIn(config) };
}

export function configuredAccount(
  real: boolean, config: Control, holder: TokenHolder,
  session: SessionStore,
  options: { fetch?: typeof fetch; deadline?: () => AbortSignal } = {},
) {
  if (!real || !accountSignInOn(config)) return undefined;
  const { clientId, clientSecret } = config.signIn;
  switch (config.models.service) {
    case 'north':
      return accountHost(holder, northSignIn({ origin: config.models.address, clientId, fetch: options.fetch }),
        options.deadline);
    case 'vertex':
      return accountHost(holder, vertexSignIn({ clientId, clientSecret, fetch: options.fetch }), options.deadline);
    default:
      return chatgptHost({ holder, store: session });
  }
}
