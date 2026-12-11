import { expect, it } from 'vitest';
import { makeHashWaiting } from '../../src/backend/busyHash';

it('an empty busy-file schedule does not start a rest that suppresses later retries', async () => {
  const timings = { busyFileWaits: [] as number[], busyFileRest: 60_000 };
  const waits: number[] = [];
  let locked = true;
  const hashWaiting = makeHashWaiting(
    (_abs, _stat, failed) => {
      if (!locked) return 'fingerprint';
      failed.code = 'EBUSY';
      return null;
    },
    ['EBUSY'],
    async (ms) => {
      waits.push(ms);
      locked = false;
    },
    timings,
  );

  expect(await hashWaiting('/room/file.pdf')).toBeNull();
  expect(waits).toEqual([]);
  timings.busyFileWaits = [25];
  expect(await hashWaiting('/room/file.pdf')).toBe('fingerprint');
  expect(waits).toEqual([25]);
});
