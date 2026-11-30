/** The address of a route: the inverse of `routeFromHash` (state.ts). */
import type { State } from './state';

export function hashOfRoute(route: State['ui']['route']): string {
  if (route.name === 'finding') return `finding-${route.dealId}-${route.findingId}`;
  if (route.name === 'question') return `q-${route.dealId}-${route.questionId}`;
  if (route.name === 'chat') return ['chat', route.dealId, route.conv].filter(Boolean).join('-');
  return 'dealId' in route ? `${route.name}-${route.dealId}` : 'deals';
}
