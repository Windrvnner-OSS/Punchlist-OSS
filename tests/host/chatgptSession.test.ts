// @vitest-environment node
import { expect, it } from 'vitest';
import { memorySession } from '../../src/host/chatgptSession';

it('holds account state for one host run only', () => {
  const first = memorySession();
  const session = { hostId: 'urn:uuid:test', clientId: 'oaiapp_test', refreshToken: 'test-refresh' };
  first.write(session);
  expect(first.read()).toEqual(session);
  expect(memorySession().read()).toBeUndefined();
});
