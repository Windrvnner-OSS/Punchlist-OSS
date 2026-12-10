import { expect, test, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { markCut } from '../../src/backend/stopCut';
import * as signIn from '../../src/app/actions/signIn';
import { offlineRevision } from '../../src/app/storeOffline';
import { fail } from '../../src/domain/result';
import type { AiSignIn } from '../../src/ports';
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

test('the detached lifetime owns rejection and stays quiet on Stop', async () => {
  const lifetime = new StoreLifetime(realTime);
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    const cause = Object.assign(new Error('connection refused ä\nexact detail'), {
      provider: 'Stand-in', model: 'test-model',
    });
    lifetime.run(async () => { throw new Error('Reading sign-in', { cause }); });
    lifetime.run(async () => { throw markCut(new Error('Stopped')); });
    await lifetime.drain();
    expect(notes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Stand-in (test-model): Reading sign-in: connection refused ä\nexact detail',
    }));
  } finally {
    installErrorNotes(undefined);
  }
});

test('the offline revision reports a returned Failure with its separate cause', async () => {
  const cause = 'Stand-in (test-model): sign-in refused ä\nexact detail';
  const read = vi.spyOn(signIn, 'readSignInRevision').mockResolvedValue(
    fail({ kind: 'failed', message: 'Could not read', cause }),
  );
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    expect(await offlineRevision({} as AiSignIn)).toBeUndefined();
    expect(notes).toHaveBeenCalledExactlyOnceWith({
      what: 'reading the offline sign-in revision', text: `Could not read: ${cause}`,
    });
  } finally {
    read.mockRestore();
    installErrorNotes(undefined);
  }
});
