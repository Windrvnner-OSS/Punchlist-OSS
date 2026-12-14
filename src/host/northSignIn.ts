import type { AccountFlow } from './accountHost';
import { oauthAccountFlow } from './oauthAccountFlow';

interface NorthOptions {
  origin: string;
  clientId: string;
  fetch?: typeof fetch;
}

/** North uses a registered public client. Refresh tokens rotate and live only in this host. */
export function northSignIn({ origin, clientId, fetch }: NorthOptions): AccountFlow {
  return oauthAccountFlow({
    approval: {
      authorize: new URL('/api/oauth/authorize', origin).href,
      registeredPort: 8765, redirectPath: '/callback', scope: 'offline_access',
    },
    token: new URL('/api/oauth/token', origin).href,
    clientId,
    requiredReplyField: 'token',
    reply: { bearer: 'optional', jwtExpiryFallback: true },
    fetch,
  });
}
