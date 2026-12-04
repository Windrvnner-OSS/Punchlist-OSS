import { samePerson } from '../domain/names';
import { fail, notFound, signedOut } from '../domain/result';
import type { Store } from './store';

/** #1739: Deferred window work belongs to the live session and its signed-in actor. */
export function windowWriteAdmission(store: Store, live: () => boolean) {
  const actor = store.get().user?.name;
  return () => {
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
    const reason = store.readOnly();
    if (reason) return fail(signedOut(reason));
  };
}
