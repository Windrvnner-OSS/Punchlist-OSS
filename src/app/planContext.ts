import type { PlanCtx } from './command';
import { FIRM, type State } from './state';
import type { Services } from '../ports';

/** What a command's plan is given: the time, who is acting, the id source and every command by name. */
export function planContextOf(
  services: Pick<Services, 'clock' | 'ids'>,
  user: State['user'],
  opId: string,
  commands: PlanCtx['commands'],
): PlanCtx {
  const actor = user?.name ?? 'Unknown';
  return { at: services.clock.now(), actor, firm: FIRM, opId, ids: services.ids, commands };
}
