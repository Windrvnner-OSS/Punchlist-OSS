import { settled } from '../domain/result';
import type { Repository } from '../ports';

/** Repository adapters return typed results even when an underlying call rejects. */
export function settledRepository(repo: Repository): Repository {
  return {
    get: (...args) => settled(() => repo.get(...args)),
    list: (...args) => settled(() => repo.list(...args)),
    transaction: (...args) => settled(() => repo.transaction(...args)),
    audit: (...args) => settled(() => repo.audit(...args)),
    watch: (...args) => repo.watch(...args),
    ...(repo.sync ? { sync: () => settled(() => repo.sync!()) } : {}),
    ...(repo.recover ? { recover: (...args) => settled(() => repo.recover!(...args)) } : {}),
    ...(repo.seen ? { seen: () => settled(() => repo.seen!()) } : {}),
  };
}
