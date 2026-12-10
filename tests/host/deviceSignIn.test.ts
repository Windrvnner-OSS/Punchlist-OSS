import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorChainText } from '../../src/domain/result';
import { bedrockSignIn } from '../../src/host/bedrockSignIn';
import { standInForDevice } from './oauthStandIn';

// Device sign-in only runs when the control file selects this provider, so refusals name it.
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return { ...actual, control: { ...actual.control, models: { ...actual.control.models, service: 'bedrock' } } };
});

const options = {
  ssoRegion: 'us-east-1', startUrl: 'https://example.com/start', account: '000000000001', role: 'User',
};
const clientSecret = 'test-client-secret';
const deviceCode = 'test-device-code';
const accessToken = 'test-access-token';

function signIn(device: object, replies: Record<string, () => Response> = {}, signal = new AbortController().signal) {
  const standIn = standInForDevice({
    '/client/register': () => Response.json({ clientId: 'device-client', clientSecret }),
    '/device_authorization': () => Response.json({
      deviceCode, verificationUriComplete: 'https://example.com/verify', ...device,
    }),
    '/token': () => Response.json({ accessToken }),
    '/federation/credentials': () => Response.json({ roleCredentials: {
      accessKeyId: 'role-id', secretAccessKey: 'role-secret', sessionToken: 'role-session', expiration: 900_000,
    } }),
    ...replies,
  });
  const openBrowser = vi.fn(async () => {});
  const result = bedrockSignIn(options, { fetch: standIn.fetch, openBrowser, signal });
  return { ...standIn, openBrowser, result };
}

beforeEach(() => {
  vi.useFakeTimers({ fakeNodeBuiltins: true });
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

describe('device polling', () => {
  it.each([[{}, 5000], [{ interval: 2 }, 2000]])('waits the supplied or default interval', async (timing, wait) => {
    const { result, polls } = signIn({ expiresIn: 60, ...timing });
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(polls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ kind: 'sso' });
    expect(polls).toEqual([wait]);
  });

  it('keeps polling after pending and adds exactly five seconds after slow_down', async () => {
    const replies = [
      Response.json({ error: 'authorization_pending' }, { status: 400 }),
      Response.json({ error: 'slow_down' }, { status: 400 }),
      Response.json({ accessToken }),
    ];
    const { result, polls } = signIn({ expiresIn: 60, interval: 2 }, { '/token': () => replies.shift()! });
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(result).resolves.toMatchObject({ kind: 'sso' });
    expect(polls).toEqual([2000, 4000, 11_000]);
  });

  it.each([
    ['expiresIn', undefined], ['expiresIn', NaN], ['expiresIn', Infinity], ['expiresIn', 0],
    ['expiresIn', -1], ['expiresIn', '60'], ['interval', NaN], ['interval', Infinity], ['interval', 0],
    ['interval', -1], ['interval', '2'],
  ])('rejects invalid %s (%s) before opening the browser or polling', async (field, value) => {
    const device = field === 'expiresIn' ? { expiresIn: value } : { expiresIn: 60, interval: value };
    const replies: Record<string, () => Response> = value === Infinity ? {
      '/device_authorization': () => new Response(JSON.stringify({
        deviceCode, verificationUriComplete: 'https://example.com/verify', ...device, [field]: 'overflow',
      }).replace('"overflow"', '1e309')),
    } : {};
    const { result, polls, openBrowser } = signIn(device, replies);
    await Promise.all([expect(result).rejects.toThrow(/invalid.*device/i), vi.advanceTimersByTimeAsync(60_000)]);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(polls).toEqual([]);
  });

  it('stops polling when the device authorization expires', async () => {
    const { result, polls } = signIn({ expiresIn: 5, interval: 2 }, {
      '/token': () => Response.json({ error: 'authorization_pending' }, { status: 400 }),
    });
    const check = expect(result).rejects.toMatchObject({
      message: expect.stringContaining('timed out'), status: 400, cause: {
        message: expect.stringContaining('authorization_pending'),
      },
    });
    await Promise.all([check, vi.advanceTimersByTimeAsync(5000)]);
    expect(polls).toEqual([2000, 4000]);
  });

  it('keeps the abort reason when canceled during the polling wait', async () => {
    const controller = new AbortController();
    const reason = new Error('Sign-in canceled by the caller.');
    const { result, polls } = signIn({ expiresIn: 60 }, {}, controller.signal);
    await vi.advanceTimersByTimeAsync(1000);
    const check = expect(result).rejects.toMatchObject({ cause: reason });
    controller.abort(reason);
    await check;
    expect(polls).toEqual([]);
  });
});

it.each([
  ['/token', 400, { error: 'expired_token', error_description: `Code expired: ${deviceCode}` },
    'expired_token: Code expired: ***'],
  ['/federation/credentials', 403, { error: 'access_denied', error_description: `Denied: ${accessToken}` },
    'access_denied: Denied: ***'],
  ['/federation/credentials', 403, { __type: 'UnauthorizedException', message: `Denied: ${accessToken}` },
    'UnauthorizedException: Denied: ***'],
  ['/federation/credentials', 403, { message: `Role unavailable: ${accessToken}` },
    'UnauthorizedException: Role unavailable: ***', { 'x-amzn-errortype': 'UnauthorizedException' }],
  ['/federation/credentials', 403, [`Role unavailable: ${accessToken}`],
    'UnauthorizedException: ["Role unavailable: ***"]', { 'x-amzn-errortype': 'UnauthorizedException' }],
  ['/token', 502, `Proxy unavailable: ${clientSecret}`, 'Proxy unavailable: ***'],
])('keeps %s refusal details (HTTP %s)', async (path, status, reply, detail, headers?: HeadersInit) => {
  const { result } = signIn({ expiresIn: 60 }, {
    [path]: () => typeof reply === 'string'
      ? new Response(reply, { status })
      : Response.json(reply, { status, headers }),
  });
  const check = result.then(
    () => { throw new Error('Expected sign-in refusal'); },
    (error: unknown) => {
      expect(error).toMatchObject({ status, cause: { status } });
      const message = errorChainText(error);
      expect(message).toContain('bedrock');
      expect(message).toContain(`HTTP ${status}`);
      expect(message).toContain(detail);
      for (const secret of [clientSecret, deviceCode, accessToken]) expect(message).not.toContain(secret);
    },
  );
  await Promise.all([check, vi.advanceTimersByTimeAsync(5000)]);
});

it('preserves HTTP status when a refused response body cannot be read', async () => {
  const { result } = signIn({ expiresIn: 60 }, {
    '/federation/credentials': () => new Response(new ReadableStream({
      start: (controller) => controller.error(new Error(`Provider reply disconnected: ${accessToken}`)),
    }), { status: 502 }),
  });
  const check = result.then(
    () => { throw new Error('Expected sign-in refusal'); },
    (error: unknown) => {
      expect(error).toMatchObject({ status: 502 });
      expect(errorChainText(error)).toContain('Provider reply disconnected: ***');
      expect(errorChainText(error)).not.toContain(accessToken);
    },
  );
  await Promise.all([check, vi.advanceTimersByTimeAsync(5000)]);
});
