import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { planServer } from '../backend/chatgptStandIn';
import { ISSUED, standIn, tokenReply } from '../desktop/chatgptStandIn';
import { ACCOUNT_MODELS } from './providerProofHarness';
import { type Fault, modelReply, planFault, QUESTION } from './providerProofReplies';

type Run = (argv: string[], input?: string) => Promise<string>;
const issuer = 'https://auth.openai.com';

export function accountProofServer() {
  const oauth = standIn(issuer);
  let fault: Fault | undefined;
  const attempts: number[] = [];
  let refreshes = 0;
  let authorization: URL;
  const api = planServer([], Object.values(ACCOUNT_MODELS), (body) => {
    const said = JSON.stringify(body.input);
    const failure = fault && said.includes(QUESTION) && planFault(fault, attempts.length);
    return failure || { text: JSON.stringify(modelReply(said)) };
  });
  oauth.tokenReplies.push((body) => {
    if (body.get('grant_type') === 'refresh_token') {
      expect(body.get('refresh_token')).toBe('refresh-' + (refreshes + 1));
      refreshes++;
      const next = refreshes + 1;
      return { body: {
        access_token: 'access-' + next, refresh_token: 'refresh-' + next, token_type: 'Bearer', expires_in: 3600,
      } };
    }
    expect(body.get('code')).toBe('fixture-code');
    expect(body.get('client_id')).toBe(ISSUED);
    const challenge = createHash('sha256').update(body.get('code_verifier')!).digest('base64url');
    expect(challenge).toBe(authorization.searchParams.get('code_challenge'));
    expect(body.get('redirect_uri')).toBe(authorization.searchParams.get('redirect_uri'));
    return { body: tokenReply({ issuer, nonce: authorization.searchParams.get('nonce')!, expiresIn: 1 }) };
  });
  return {
    api, attempts,
    refreshes: () => refreshes,
    grants: () => oauth.tokenBodies.map((body) => body.get('grant_type')),
    inject(next?: Fault) {
      fault = next;
      attempts.length = 0;
    },
    async signIn(run: Run) {
      const started = JSON.parse(await run(['login', '--sso', '--format', 'json']));
      authorization = new URL(started.data.link);
      expect(authorization.origin).toBe(issuer);
      const callback = new URL(authorization.searchParams.get('redirect_uri')!);
      callback.search = new URLSearchParams({
        state: authorization.searchParams.get('state')!, code: 'fixture-code', client_id: ISSUED,
      }).toString();
      await run(['login', '--callback'], callback.href);
    },
    async serve(request: Request) {
      const url = new URL(request.url);
      if (url.origin === issuer) {
        const body = request.body ? await request.text() : undefined;
        return oauth.fetch(request.url, { method: request.method, body });
      }
      if (fault && url.pathname === '/v1/responses' && (await request.clone().text()).includes(QUESTION)) {
        attempts.push(Date.now());
        if (fault === 'disconnect') return undefined;
      }
      return api.fetch(request);
    },
  };
}
