import type { CatalogRequest } from '../app/dispatchCatalog';
import { fail } from '../domain/result';
import type { Parsed } from './argv';
import type { CatalogClient } from './main';

export const autoUnresolved = (command: string, args: Parsed) =>
  command === 'add unresolved' && !args.booleans.has('preview') && !args.flags.has('preview')
  && !['points', 'links', 'out'].some((name) => args.flags.has(name));

/** Pass every offer to the existing hosted confirmation. A retry-only preview is printed without a write. */
export async function dispatchUnresolved(client: CatalogClient, request: CatalogRequest) {
  const prepared = await client.dispatch(request);
  if (!prepared.ok || prepared.value.kind !== 'action') return prepared;
  const { data } = prepared.value;
  if (!data || typeof data !== 'object' || !('points' in data) || !('links' in data)
    || !Array.isArray(data.points) || !Array.isArray(data.links)) {
    return fail({ kind: 'failed', message: 'The unresolved preview has no points or links list' });
  }
  if (!data.points.length && !data.links.length) return prepared;
  return client.dispatch({ name: 'ApplyUnresolved', input: { ...(request.input as object), ...data } });
}
