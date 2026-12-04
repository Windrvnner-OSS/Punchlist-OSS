import { WORKSTREAMS } from '../domain/model';
import { namesMatch } from '../domain/names';
import { groupedWorkstreams, NO_WORKSTREAM, selectedWorkstream } from '../domain/order';

/**
 * The workstreams an edit control offers (#262): the firm's own and the ones records use, A to Z, with spellings that
 * differ only in capitals or accents listed once. A blank, or a workstream named like the list's own "No workstream",
 * is none: the control adds its own.
 */
export function workstreamPickList(used: Iterable<string>): string[] {
  return groupedWorkstreams([...WORKSTREAMS, ...used]).filter((name) => name !== NO_WORKSTREAM);
}

/** The entry a stored workstream is shown as: its group's, while the stored value stays as it is. */
export const shownWorkstream = (options: string[], stored: string): string =>
  !stored.trim() || namesMatch(stored, NO_WORKSTREAM) ? '' : selectedWorkstream(options, stored);
