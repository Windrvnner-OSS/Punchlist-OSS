import { BUSY_WAITS, REST_MS } from './nodeFolder';
import { sleep } from './sleep';
import type { FileStat } from './statKey';

/** Wait briefly for a fingerprint when a save, sync, or virus scan holds the file. */
export function makeHashWaiting(
  hashOf: (abs: string, stat: FileStat | undefined, failed: { code?: string }) => string | null,
  busyCodes: readonly string[],
) {
  // A file still locked after all retries gets only one attempt per access until its rest expires.
  const resting = new Map<string, number>();

  function canRetry(abs: string, code: string | undefined): boolean {
    if (!busyCodes.includes(code ?? '')) return false;
    return !(Date.now() < (resting.get(abs) ?? 0));
  }

  return async function hashWaiting(abs: string): Promise<string | null> {
    const failed: { code?: string } = {};
    let hash = hashOf(abs, undefined, failed);
    if (hash !== null || !canRetry(abs, failed.code)) return hash;
    for (const ms of BUSY_WAITS) {
      await sleep(ms);
      failed.code = undefined;
      hash = hashOf(abs, undefined, failed);
      if (hash !== null) {
        resting.delete(abs);
        return hash;
      }
      if (!busyCodes.includes(failed.code ?? '')) return null;
    }
    resting.set(abs, Date.now() + REST_MS);
    return null;
  };
}
