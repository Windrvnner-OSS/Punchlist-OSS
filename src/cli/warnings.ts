import { escapeLine } from './escapeLine';

interface Noticed { notice?: unknown }

/** The notices drafts carry: the drafts of each listed family, or the drafts of one document (#1801). */
function draftNotices(data: unknown): string[] {
  const holder = data as { families?: { drafts?: Noticed[] }[]; drafts?: Noticed[] } | null;
  const drafts = [...(holder?.families ?? []).flatMap((family) => family.drafts ?? []), ...(holder?.drafts ?? [])];
  return drafts.flatMap(({ notice }) => typeof notice === 'string' ? [notice] : []);
}

/**
 * One `Warning:` line for each notice in a result's data, for stderr in text mode. JSON keeps the notice as a field
 * and nothing is stopped: a missing newest draft is a fact to see, not a failure (#1801).
 */
export function warningLines(data: unknown): string[] {
  if (data === null || typeof data !== 'object') return [];
  return draftNotices(data).map((notice) => `Warning: ${escapeLine(notice)}`);
}
