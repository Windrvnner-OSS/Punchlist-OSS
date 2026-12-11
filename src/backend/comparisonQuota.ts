import { fail, type Failure } from '../domain/result';

/** A comparison may have failed separately before the spend cap was reported. */
export function comparisonQuota(quota: Failure, cause: string | undefined) {
  const failure = cause && cause !== quota.message ? { ...quota, cause } : quota;
  return fail(failure);
}
