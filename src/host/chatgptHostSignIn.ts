import type { TokenHolder } from '../backend/signInToken';
import type { Control } from '../control';
import { accountHost, type AccountHost } from './accountHost';
import { chatgptSignIn, type ChatgptDeps } from './chatgptSignIn';

export function chatgptHost(deps: ChatgptDeps & { holder: TokenHolder }): AccountHost {
  return accountHost(deps.holder, {
    signIn: (io) => chatgptSignIn(deps, io),
    hasRefresh: () => !!deps.store.read()?.refreshToken,
    forget: () => deps.store.clear(),
  });
}
