import type { Research } from '../ports';

/**
 * Whether an answer shows its research label: a run still being worked on always does (it carries Stop and the wait
 * notice); an answered chat does only when it took steps, so an answer given without a search shows none (#1498).
 */
export const showsResearchLabel = (research: Research | undefined, working = false): boolean =>
  working || (research?.steps.length ?? 0) > 0;

/** How long a run has been going: from when it started to `now`; nothing yet when it has no start (#1407). */
export const researchElapsedMs = (since: string | undefined, now: number): number =>
  now - (since ? Date.parse(since) : now);
