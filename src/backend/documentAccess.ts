import { chained, isKind } from '../domain/errors';
import { retryWhenBusy } from './nodeFolder';
import { control } from '../control';
import { retryWaitFor } from './sleep';
import { isStopCut } from './stopCut';

const waitForRetry = retryWaitFor();
const canRetryAccess = (error: unknown) =>
  !isDocumentAccessFailure(error) && !isStopCut(error) && !isKind(error, 'LOCAL_DATA_RECOVERY_PENDING');

export function isDocumentAccessFailure(error: unknown): boolean {
  return (error as { documentAccess?: boolean } | null)?.documentAccess === true;
}

/** A synchronous access probe gets the same bounded waits as other filesystem reads. */
export function readDocumentAccess<T>(what: string, read: () => T): T {
  try {
    return retryWhenBusy(read, control.timings.busyFileWaits, canRetryAccess);
  } catch (error) {
    if (!canRetryAccess(error)) throw error;
    throw accessFailure(what, error);
  }
}

function accessFailure(what: string, error: unknown) {
  return Object.assign(chained(what, error), { documentAccess: true });
}

/** Asynchronous filesystem reads follow the same wait budget without blocking the host. */
export async function readDocumentAccessAsync<T>(
  what: string, read: () => Promise<T>, retry: (error: unknown) => boolean = () => true,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!canRetryAccess(error)) throw error;
      const wait = control.timings.busyFileWaits[attempt];
      if (wait === undefined || !retry(error)) throw accessFailure(what, error);
      await waitForRetry(wait);
    }
  }
}
