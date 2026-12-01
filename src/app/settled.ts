import { fail, type Result } from '../domain/result';

/**
 * A service call that rejects instead of returning a failure is a failed result, so the caller's own failed path
 * clears the in-progress mark it set before the call (#1632).
 */
export async function settled<T>(call: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call();
  } catch (error) {
    return fail({ kind: 'failed', message: error instanceof Error ? error.message : String(error) });
  }
}
