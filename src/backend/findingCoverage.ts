// An item's check finding that repeats an advisor-report finding already on the deal is the same issue, so the item
// takes that finding instead of raising a second one (same job as the issues-list import: the model names a finding by
// its id among those shown, and code checks the id, issuesListSorter.ts).
import { stripMarkers } from '../domain/cite';
import { plainCited, type Cited } from '../domain/citedValue';
import type { Source } from '../domain/model';
import { citeFinding } from './reportsKit';
import { issuesListSorter, type AskSort, type SortedPoint } from './issuesListSorter';

/** a finding an item's check may repeat, as the sort call shows it */
export type Candidate = { id: string; title: string; text?: string };

export type StoredRow = { envelope: { data: unknown }; conflict?: readonly unknown[] };
type StoredFinding = {
  id: string; title?: string; body?: (string | Cited)[]; status?: string; report?: string; itemId?: string;
};

/**
 * The open findings an advisor report raised, each with its words, one an item took included (several items may
 * name one finding). One in two versions waits for a person and cannot be taken, so it is not offered. The only ones a
 * check's finding is compared with.
 */
export function coverageCandidates(findings: StoredRow[], tombstones: StoredRow[]): Candidate[] {
  const deleted = new Set(tombstones.flatMap(({ envelope }) => {
    const { kind, snapshot } = envelope.data as { kind?: string; snapshot?: { id?: string } };
    return (kind ?? 'finding') === 'finding' && snapshot?.id ? [snapshot.id] : [];
  }));
  return findings.flatMap(({ envelope, conflict }) => {
    const f = envelope.data as StoredFinding;
    const open = (f.status ?? 'open') === 'open' && !conflict?.length;
    return f.report && open && !deleted.has(f.id) && typeof f.title === 'string'
      ? [{ id: f.id, title: f.title, text: plainWords(f.body) }] : [];
  });
}

/** a finding's words as the model reads them, without its source markers */
const plainWords = (body: (string | Cited)[] = []) =>
  body.map((paragraph) => (typeof paragraph === 'string' ? stripMarkers(paragraph) : plainCited(paragraph))).join(' ');

/** what an item's row says when it takes a report finding: the check's own words stay in the check log */
export const coveredNote = (f: { title: string; body: string[] }) =>
  `Covered by an advisor-report finding. The check found: ${f.title}: ${plainWords(f.body)}`;

/** the open advisor-report finding a check line already names, so a second check of the item asks nothing */
export function namedReportFinding(
  rows: StoredRow[], line: { result?: string; finding?: string } | undefined,
): string | undefined {
  if (line?.result !== 'finding' || !line.finding) return undefined;
  const row = rows.find(({ envelope }) => (envelope.data as StoredFinding).id === line.finding);
  const f = row?.envelope.data as StoredFinding | undefined;
  return f?.report && ((f.status ?? 'open') === 'open' || row?.conflict?.length) ? line.finding : undefined;
}

const HEADS = {
  findings: 'These are findings an advisor\'s report raised on a deal',
  points: 'This is a finding raised by checking one checklist item against the deal\'s documents',
};

type Deps = {
  candidates: Candidate[];
  fast: string;
  /** what a call is sized to fill, and the most the service takes */
  budget: number;
  limit: number;
  workstreams: readonly string[];
  askSort: AskSort;
};

/**
 * The id of the candidate finding that raises the same issue as `point`, or undefined. Only an id the call showed is
 * taken. A failed or unreadable reply throws with the provider's own error text, for the caller to keep.
 */
export async function coveringFinding(
  d: Deps, point: { text: string },
): Promise<string | undefined> {
  if (!d.candidates.length) return undefined;
  const sorted = new Map<number, SortedPoint>();
  const sort = issuesListSorter({ ...d, findings: d.candidates, points: [{ text: point.text }], heads: HEADS },
    sorted, d.askSort);
  if (!await sort([0], 3)) throw new Error('The reply left the finding out, even when asked about it alone.');
  const same = sorted.get(0)?.same;
  return same && 'finding' in same ? same.finding : undefined;
}

type TakeDeps = Omit<Deps, 'candidates'> & {
  writes: Parameters<typeof citeFinding>[0];
  /** keeps a failed or unreadable coverage reply, with the provider's own error text */
  keep: (error: unknown) => void;
  /** a service that cannot be reached stops the check, as everywhere else in it */
  unreachable: (error: unknown) => boolean;
};

/**
 * The advisor-report finding an item's new finding repeats, taken for the item (it gets the item's id and the check's
 * sources, as a later report read adds its own), or undefined when none is, the model could not say, or the finding
 * could not be taken: the caller then raises the item's own, as before. Two findings are recoverable, a lost one
 * is not.
 */
export async function takeCoveringFinding(
  d: TakeDeps, rows: StoredRow[], tombstones: StoredRow[], itemId: string,
  f: { title: string; body: string[]; sources: Source[] },
): Promise<string | undefined> {
  const candidates = coverageCandidates(rows, tombstones);
  try {
    const id = await coveringFinding({ ...d, candidates }, { text: `${f.title}: ${plainWords(f.body)}` });
    return id && await citeFinding(d.writes, id, f.sources, { itemId }) ? id : undefined;
  } catch (error) {
    if (d.unreachable(error)) throw error;
    d.keep(error);
    return undefined;
  }
}
