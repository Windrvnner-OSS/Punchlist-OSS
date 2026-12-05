import { nameCanon, namesMatch } from './names';
import { WORKSTREAMS } from './model';

/**
 * The order of every list a person picks from: A to Z, whoever named the entries (the app, the firm, a rename or an
 * import). Case and accents are ignored and numbers go in number order ("Phase 2" before "Phase 10"), as a person reads
 * them. Names that differ only in case or accents keep a fixed order between them, so a list never shuffles from one
 * look to the next. A "No …", "None", "Not recorded" or "Custom" option is not a name: the caller puts it after the
 * list.
 */
const collator = new Intl.Collator('en-US', { sensitivity: 'base', numeric: true });
export const byName = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** The names A to Z, each once, blanks left out (the caller adds its own "No …" option after them). */
export const alphabetical = (names: Iterable<string>): string[] => [...new Set([...names].filter((x) => x.trim()))].sort(byName);

/** The workstreams to pick from: the app's own and any other a record uses (an import can bring its own), A to Z. */
export const workstreamChoices = (used: Iterable<string> = []): string[] => alphabetical([...WORKSTREAMS, ...used]);

/** What a record with no workstream is listed under, last in every list. */
export const NO_WORKSTREAM = 'No workstream';

/** A blank workstream and the list's own label share the last group. */
export const workstreamLabel = (name: string): string =>
  !name.trim() || namesMatch(name, NO_WORKSTREAM) ? NO_WORKSTREAM : name.trim();

export const byWorkstream = (a: string, b: string): number =>
  Number(a === NO_WORKSTREAM) - Number(b === NO_WORKSTREAM) || byName(a, b);

/**
 * The label a workstream is listed under (#262): the firm's configured spelling when its group has one, so a stray
 * spelling in a file never renames it, else the group's first spelling. Stored text is never changed. Built once over
 * the names being listed.
 */
export function workstreamGrouper(names: Iterable<string>): (name: string) => string {
  // each distinct text once (#1739): a deal's questions repeat a dozen workstreams and name matching is costly
  const canon = nameCanon(Array.from(new Set(names), workstreamLabel));
  return (name) => {
    const group = canon(workstreamLabel(name));
    return WORKSTREAMS.find((configured) => namesMatch(configured, group)) ?? group;
  };
}

/** One label per matching group, for headings and filters. */
export function groupedWorkstreams(names: Iterable<string>) {
  const labels = [...new Set(names)];
  const label = workstreamGrouper(labels);
  return [...new Set(labels.map(label))].sort(byWorkstream);
}

export const selectedWorkstream = (choices: string[], chosen: string): string =>
  choices.find((choice) => namesMatch(choice, chosen)) ?? chosen;

/**
 * The stored workstream texts once each (#1739): a list of 2,000 rows has a dozen of them, and the name matching that
 * labels and groups them is costly, so it runs per distinct text and not per row.
 */
export const distinctWorkstreams = (rows: { workstream: string }[]) =>
  [...new Set(rows.map((row) => row.workstream))].map((workstream) => ({ workstream }));
