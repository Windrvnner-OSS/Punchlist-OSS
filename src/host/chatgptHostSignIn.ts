import type { TokenHolder } from '../backend/signInToken';
import type { Control } from '../control';
import { accountHost, type AccountHost } from './accountHost';
import { chatgptSignIn, type ChatgptDeps } from './chatgptSignIn';

export const accountSignInOn = (config: Pick<Control, 'models' | 'signIn'>) =>
  config.signIn.sso && (config.models.service === 'chatgpt'
    || (config.models.service === 'north' && !!config.signIn.clientId));

export function chatgptHost(deps: ChatgptDeps & { holder: TokenHolder }): AccountHost {
  return accountHost(deps.holder, {
    signIn: (io) => chatgptSignIn(deps, io),
    hasRefresh: () => !!deps.store.read()?.refreshToken,
    forget: () => deps.store.clear(),
  });
}
