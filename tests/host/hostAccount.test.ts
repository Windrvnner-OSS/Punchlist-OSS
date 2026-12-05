import { afterEach, expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { chatgptSession } from '../../src/host/chatgptSession';
import { renewChatgptSignIn } from '../../src/host/chatgptSignIn';
import { hostAccount } from '../../src/host/hostAccount';
import { providerSignIn } from '../../src/host/providerSignIn';

vi.mock('../../src/host/chatgptSession', { spy: true });
vi.mock('../../src/host/chatgptSignIn', { spy: true });
vi.mock('../../src/host/providerSignIn', { spy: true });

const profile = 'install-local';
const config = (service: typeof control.models.service, sso: boolean) => ({
  ...control,
  signIn: { ...control.signIn, sso },
  models: { ...control.models, service },
});

afterEach(() => vi.resetAllMocks());

it.each([[false, true], [true, false]])('does not prepare an account for real=%s and sso=%s', (real, sso) => {
  expect(hostAccount(profile, real, config('chatgpt', sso))).toEqual({});
  expect(chatgptSession).not.toHaveBeenCalled();
  expect(providerSignIn).not.toHaveBeenCalled();
});

it('provides browser sign-in without a renewal or session store for an ordinary OAuth provider', () => {
  const account = hostAccount(profile, true, config('gateway', true));
  expect(account.browserSignIn).toBeTypeOf('function');
  expect(account.renew).toBeUndefined();
  expect(chatgptSession).not.toHaveBeenCalled();
});

it('uses the same install-local account state for browser sign-in and silent renewal', async () => {
  const store = { read: vi.fn(), write: vi.fn() };
  const credential = { token: 'fixture-token', kind: 'sso' as const };
  vi.mocked(chatgptSession).mockReturnValue(store);
  vi.mocked(renewChatgptSignIn).mockResolvedValue(credential);
  const settings = config('chatgpt', true);
  const account = hostAccount(profile, true, settings);
  const { signal } = new AbortController();

  expect(chatgptSession).toHaveBeenCalledExactlyOnceWith(profile, expect.objectContaining({
    encrypt: expect.any(Function), decrypt: expect.any(Function),
  }));
  expect(providerSignIn).toHaveBeenCalledExactlyOnceWith(settings, { store });
  expect(account.browserSignIn).toBeTypeOf('function');
  await expect(account.renew?.(signal)).resolves.toEqual(credential);
  expect(renewChatgptSignIn).toHaveBeenCalledExactlyOnceWith({ store }, signal);
});
