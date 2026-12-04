import { submitUnresolved } from './addUnresolved';
import { clearAppliedUnresolvedChoices, serializeUnresolvedChoices } from './addUnresolvedChoices';
import { windowCatalog } from './windowCatalog';
import type { Store } from './store';

export function keepWindowUnresolvedChoices(
  store: Store, dealId: string, choices: Parameters<typeof serializeUnresolvedChoices>[0],
) {
  void windowCatalog(store).dispatch({
    name: 'KeepUnresolvedChoices',
    input: { dealId, ...serializeUnresolvedChoices(choices) },
  });
  return choices;
}

export async function submitWindowUnresolved(
  store: Store, dealId: string, selected: Parameters<typeof submitUnresolved>[2],
) {
  const clearChoices = clearAppliedUnresolvedChoices(dealId);
  const result = await submitUnresolved(store, dealId, selected);
  if (result.kind === 'added') clearChoices();
  return result;
}
