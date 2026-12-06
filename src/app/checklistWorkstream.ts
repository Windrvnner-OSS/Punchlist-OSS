import type { Finding } from '../domain/model';
import { checklistWorkstream } from '../domain/workstreams';
import type { State } from './state';

/** #1960: Take headings from the deal's item record, never from a check row or another deal. */
export function workstreamFor(
  { items }: Pick<State, 'items'>, dealId: string, itemId?: string, finding?: Finding,
): string {
  const item = itemId ? items[itemId] : undefined;
  return checklistWorkstream(item?.dealId === dealId ? item : undefined, finding);
}
