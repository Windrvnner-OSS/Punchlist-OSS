import { expect, it } from 'vitest';
import { control } from '../../src/control';
import { hostAccount } from '../../src/host/hostAccount';

const config = (service: typeof control.models.service, sso: boolean) => ({
  ...control,
  signIn: { ...control.signIn, sso },
  models: { ...control.models, service },
});

it.each([[false, true], [true, false]])('does not offer OAuth for real=%s and sso=%s', (real, sso) => {
  expect(hostAccount(real, config('gateway', sso))).toEqual({});
});

it('provides system-browser sign-in for an ordinary OAuth provider', () => {
  expect(hostAccount(true, config('gateway', true)).browserSignIn).toBeTypeOf('function');
});

it('leaves ChatGPT account sign-in to the host-owned pending attempt', () => {
  expect(hostAccount(true, config('chatgpt', true))).toEqual({});
});

it('leaves Vertex AI sign-in to the account host that keeps its refresh token', () => {
  const vertex = { ...config('vertex', true), signIn: { ...control.signIn, sso: true, clientId: 'google-client' } };
  expect(hostAccount(true, vertex)).toEqual({});
});
