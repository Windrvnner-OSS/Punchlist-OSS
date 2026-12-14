import type { AccountFlow } from './accountHost';
import { oauthAccountFlow } from './oauthAccountFlow';

interface VertexOptions {
  clientId: string;
  clientSecret?: string;
  fetch?: typeof fetch;
}

/**
 * Google's OAuth 2.0 for installed apps (developers.google.com/identity/protocols/oauth2/native-app): a loopback
 * redirect with PKCE, a client secret only when one is set (it is optional), and a refresh token that is always
 * returned, renewed with a form POST of `grant_type=refresh_token` to the token endpoint. Its reply names no new
 * refresh token. `prompt=consent` is gcloud's default for an installed-app sign-in; the guide says it ensures a new
 * refresh token is issued when the person already granted access.
 */
export function vertexSignIn({ clientId, clientSecret, fetch }: VertexOptions): AccountFlow {
  return oauthAccountFlow({
    approval: {
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      scope: 'https://www.googleapis.com/auth/cloud-platform', prompt: 'consent',
    },
    token: 'https://oauth2.googleapis.com/token',
    clientId,
    clientSecret,
    reply: { bearer: 'required' },
    fetch,
  });
}
