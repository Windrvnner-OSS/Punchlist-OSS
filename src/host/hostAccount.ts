import { accountSignInOn, control, type Control } from '../control';
import { providerSignIn } from './providerSignIn';

/** Only real, SSO-enabled hosts get system-browser sign-in. Account sign-in is handled separately (#1875). */
export function hostAccount(real: boolean, config: Control = control) {
  if (!real || !config.signIn.sso || accountSignInOn(config)) return {};
  return { browserSignIn: providerSignIn(config) };
}
