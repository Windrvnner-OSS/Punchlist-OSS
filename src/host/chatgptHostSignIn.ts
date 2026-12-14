import type { TokenHolder } from '../backend/signInToken';
import { accountHost, type AccountHost } from './accountHost';
import { chatgptSignIn, revokeRefreshToken, type ChatgptDeps } from './chatgptSignIn';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { takeTurn } from './oauth';

export function chatgptHost(deps: ChatgptDeps & { holder: TokenHolder }): AccountHost {
  let readProblem: string | undefined;
  /** why the last sign-out could not confirm the revocation; the person can disconnect the app in the account's settings */
  let unrevoked: string | undefined;
  const hasRefresh = () => {
    try {
      const saved = deps.store.read();
      readProblem = undefined;
      return !!saved?.refreshToken;
    } catch (error) {
      const problem = errorText(error);
      if (problem !== readProblem) noted(error, 'reading the saved sign-in');
      readProblem = problem;
      return false;
    }
  };
  const host = accountHost(deps.holder, {
    signIn: (io) => {
      unrevoked = undefined;   // a new sign-in ends the note about the last sign-out
      return chatgptSignIn(deps, io);
    },
    hasRefresh,
    // Behind a renewal that is still running, so its rotated token is not saved again afterwards. The registration
    // stays: a new sign-in on this PC uses the same host id and client id and registers no second agent.
    forget: () => takeTurn(deps.store, async () => {
      const kept = deps.store.read();
      if (!kept?.refreshToken) return;
      unrevoked = undefined;
      // Revoked before it is forgotten. If that cannot be confirmed the token is still removed here and the
      // person is told to disconnect the app in the account's settings (the sign-in docs, profiles and sessions).
      await revokeRefreshToken(deps, kept).catch((error: unknown) => {
        noted(error, 'revoking the account refresh token at sign-out');
        unrevoked = `Signed out here, but the account service did not confirm revoking this PC's access `
          + `(${errorText(error)}). Disconnect Punchlist in the account's connected apps settings.`;
      });
      deps.store.write({ hostId: kept.hostId, clientId: kept.clientId });
    }),
  });
  const problem = host.problem;
  return Object.assign(host, { problem: () => problem() ?? readProblem ?? unrevoked });
}
