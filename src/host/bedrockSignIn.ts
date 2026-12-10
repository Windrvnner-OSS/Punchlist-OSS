/** IAM Identity Center device authorization followed by an exchange for temporary AWS role credentials. */
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { BEDROCK_SERVICE_NAME, bedrockErrorType } from '../backend/bedrockError';
import { readTextKeepingRefusal } from '../backend/requestRetry';
import type { Credential } from '../backend/signInToken';
import { chained } from '../domain/errors';
import { type BrowserSignIn, jsonOrText, parsedReply, refusalCode, refusedRequest } from './oauth';

interface BedrockSignInOptions {
  ssoRegion: string;
  startUrl: string;
  account: string;
  role: string;
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
type Registration = { clientId: string; clientSecret: string };
const deviceReply = z.object({
  deviceCode: z.string(),
  verificationUriComplete: z.string(),
  expiresIn: z.number().finite().positive(),
  interval: z.number().finite().positive().default(5),
});
const REFUSED = 'The identity provider refused sign-in.';

export async function bedrockSignIn(o: BedrockSignInOptions, io: BrowserSignIn): Promise<Credential> {
  const suffix = o.ssoRegion.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const oidc = `https://oidc.${o.ssoRegion}.${suffix}`;
  const go = io.fetch ?? fetch;
  const post = (path: string, payload: object) => go(oidc + path, {
    method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json' },
    signal: io.signal, redirect: 'error',
  });
  const registration = await post('/client/register', {
    clientName: 'Punchlist', clientType: 'public', scopes: ['sso:account:access'],
  });
  const { clientId, clientSecret } = await accepted<Registration>(registration);
  const client = { clientId, clientSecret };
  const reply = await post('/device_authorization', { ...client, startUrl: o.startUrl });
  const parsed = deviceReply.safeParse(await accepted<unknown>(reply, [clientSecret]));
  if (!parsed.success) throw chained('The identity provider returned an invalid device reply.', parsed.error);
  const device = parsed.data;
  const verification = new URL(device.verificationUriComplete);
  if (verification.protocol !== 'https:') {
    throw new Error('The identity provider returned an invalid verification URL.');
  }
  const until = Date.now() + device.expiresIn * 1000;
  await io.openBrowser(verification.href);
  const poll = () => post('/token', { ...client, deviceCode: device.deviceCode, grantType: DEVICE_GRANT });
  const accessToken = await waitForApproval(poll, device.interval, until, io.signal, [clientSecret, device.deviceCode]);
  const roles = new URL(`https://portal.sso.${o.ssoRegion}.${suffix}/federation/credentials`);
  roles.search = new URLSearchParams({ account_id: o.account, role_name: o.role }).toString();
  const role = await accepted<{ roleCredentials?: {
    accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: number;
  } }>(await go(roles, {
    headers: { 'x-amz-sso_bearer_token': accessToken }, signal: io.signal, redirect: 'error',
  }), [accessToken]);
  const credentials = role.roleCredentials;
  if (!credentials?.accessKeyId || !credentials.secretAccessKey || !credentials.sessionToken
    || !Number.isFinite(credentials.expiration) || credentials.expiration <= Date.now()) {
    throw new Error('The identity provider did not return usable role credentials.');
  }
  return {
    token: JSON.stringify({
      accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
    }),
    kind: 'sso', expiresAt: credentials.expiration,
  };
}

async function accepted<T>(reply: Response, secrets: string[] = []): Promise<T> {
  const text = await replyText(reply);
  if (!reply.ok) {
    const body = refusalBody(reply, text);
    const refusal = refusedRequest('Sign-in request', reply.status, body, secrets, BEDROCK_SERVICE_NAME);
    throw chained(REFUSED, refusal);
  }
  return parsedReply<T>(text, 'The identity provider', secrets);
}

async function replyText(reply: Response): Promise<string> {
  try {
    return await readTextKeepingRefusal(reply);
  } catch (error) {
    throw chained('The identity provider reply could not be read.', error);
  }
}

/** Role refusals use the same exception code fields as the model connector. */
function refusalBody(reply: Response, text: string): unknown {
  const parsed = jsonOrText(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const body = parsed as Record<string, unknown>;
    const description = body.error_description ?? body.message;
    if (refusalCode(body) !== undefined) return { error: body.error, error_description: description };
    return { error: bedrockErrorType(reply.headers, body), error_description: description ?? text };
  }
  return { error: bedrockErrorType(reply.headers), error_description: text };
}

async function waitForApproval(
  poll: () => Promise<Response>, seconds: number, until: number, signal: AbortSignal, secrets: string[],
) {
  let interval = seconds * 1000;
  let pending: Error | undefined;
  while (until - Date.now() > interval) {
    try {
      await sleep(interval, undefined, { signal });
    } catch (error) {
      throw chained('The identity provider sign-in wait was interrupted.', error);
    }
    const reply = await poll();
    const text = await replyText(reply);
    if (reply.ok) {
      const body = parsedReply<{ accessToken?: string }>(text, 'The identity provider', secrets);
      if (body?.accessToken) return body.accessToken;
    }
    const body = refusalBody(reply, text);
    const refusal = refusedRequest('Device approval request', reply.status, body, secrets, BEDROCK_SERVICE_NAME);
    const code = refusalCode(body);
    if (code === 'slow_down') interval += 5000;
    else if (code !== 'authorization_pending') {
      throw chained('The identity provider did not approve sign-in.', refusal);
    }
    pending = refusal;
  }
  const timeout = 'The identity provider sign-in timed out.';
  throw pending ? chained(timeout, pending) : new Error(timeout);
}
