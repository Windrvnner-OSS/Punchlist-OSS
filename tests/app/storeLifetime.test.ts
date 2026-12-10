import { expect, test, vi } from 'vitest';
import { StoreLifetime } from '../../src/app/storeLifetime';
import { realTime } from '../../src/app/storeTime';

test('a stopped Store wait resolves without registering a timer or a wake callback', async () => {
  const after = vi.fn(realTime.after);
  const register = vi.fn();
  const lifetime = new StoreLifetime({ ...realTime, after });
  lifetime.stop();

  await lifetime.wait(1000, register);

  expect(register).not.toHaveBeenCalled();
  expect(after).not.toHaveBeenCalled();
});
