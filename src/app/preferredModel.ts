import type { Prefs, State } from './state';

export function preferredModel(prefs: Prefs, models: State['models'], sessionDefault: string): string {
  return prefs.model && models.some((model) => model.id === prefs.model) ? prefs.model : sessionDefault;
}
