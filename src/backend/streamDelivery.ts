import { chained } from '../domain/errors';
import { errorText } from '../domain/result';
import type { CheckDelivery } from '../ports';
import type { SharedFirstStream } from './sharedFirstStream';

export function requireCommitted(outcome: ReturnType<SharedFirstStream['save']>, label: 'Check' | 'Document') {
  if (outcome.status === 'committed') return outcome.save.sealed;
  const action = outcome.status === 'refused' ? `${label} save refused` : 'Checking delivery';
  throw chained(`${action} (${outcome.save.target})`, outcome.error);
}

export function deliveryOf(
  view: ReturnType<SharedFirstStream['refresh']>, stream?: 'journal',
): CheckDelivery {
  const saves: CheckDelivery['saves'] = view.drafts.map((draft) => ({
    id: draft.sealed.saveId, stream, state: draft.status === 'refused' ? 'refused' : 'checking', cause: draft.cause,
  }));
  for (const { sealed, error } of view.held) {
    if (!saves.some(({ id }) => id === sealed.saveId)) {
      saves.push({ id: sealed.saveId, stream, state: 'held', cause: errorText(error) });
    }
  }
  return { incomplete: view.incomplete, saves };
}

