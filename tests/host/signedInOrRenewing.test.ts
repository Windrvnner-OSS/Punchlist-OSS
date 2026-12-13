import { expect, it } from 'vitest';
import { signedInOrRenewing } from '../../src/backend/signInToken';
import { hostModelOptions } from '../../src/host/hostModel';

/** #2275: the signed-in-or-renewing rule is written once, and the host's model options use it */
it.each([
  [true, false, true],
  [false, true, true],
  [false, false, false],
])('counts signedIn=%s renewing=%s as signed in: %s', (signedIn, renewing, expected) => {
  const holder = { signedIn: () => signedIn, renewing: () => renewing, waiting: () => false };
  expect(signedInOrRenewing(holder)).toBe(expected);
  const options = hostModelOptions(holder as never, undefined, {} as never);
  expect(options.signedInNow()).toBe(expected);
});
