// @vitest-environment node
// Editing the control file's `limits.ssoTries` changes how many quick refusals stop single sign-on opening itself.
import { expect, it, vi } from 'vitest';
import { ssoTries } from '../../src/desktop/token';

const mutable = vi.hoisted(() => ({ tries: 3 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get ssoTries() { return mutable.tries; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const NOW = Date.parse('2026-01-01T00:00:00Z');
const token = (n: number) => {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ sub: `u${n}`, exp: NOW / 1000 + 3600 })}.x`;
};

/** how many refused tokens it takes before the window stops opening by itself */
const refusalsUntilGaveUp = () => {
  const tries = ssoTries();
  for (let n = 1; n <= 30; n++) {
    tries.took(token(n), NOW);
    tries.signedOut(NOW + 1000);
    if (tries.gaveUp()) return n;
  }
  return Infinity;
};

it.each([1, 2, 3, 7])('gives up after %i quick refusals when the control file says so', (tries) => {
  mutable.tries = tries;
  expect(refusalsUntilGaveUp()).toBe(tries);
});
