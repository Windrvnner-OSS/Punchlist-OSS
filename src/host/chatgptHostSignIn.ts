import type { TokenHolder } from '../backend/signInToken';
import { accountHost, type AccountHost } from './accountHost';
import { chatgptSignIn, type ChatgptDeps } from './chatgptSignIn';
import { takeTurn } from './oauth';

export function chatgptHost(deps: ChatgptDeps & { holder: TokenHolder }): AccountHost {
  return accountHost(deps.holder, {
    signIn: (io) => chatgptSignIn(deps, io),
    hasRefresh: () => !!deps.store.read()?.refreshToken,
    // Behind a renewal that is still running, so its rotated token is not saved again afterwards. The registration
    // stays: a new sign-in on this PC uses the same host id and client id and registers no second agent.
    forget: () => takeTurn(deps.store, async () => {
      const kept = deps.store.read();
      if (kept?.refreshToken) deps.store.write({ hostId: kept.hostId, clientId: kept.clientId });
    }),
  });
}
