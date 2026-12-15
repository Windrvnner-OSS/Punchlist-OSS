// Sorting the points of an issues list against the deal's findings and the list's earlier points (#1162, #1026, B11).
// Every point and finding is shown in full. What does not fit one call goes in shares, each a call of its own beside
// the part's own points; a point keeps the first "same" any share names.
// An issues list's points also get a short title from the model (#1026).
import { oneLine } from '../domain/whitespace';
import { workstreamOf } from '../domain/workstreams';
import { isTooLong, tokensOf, tooLong, TOO_LONG_ASK } from './limits';
import { int, isObject, json, list } from './lenient';
import { unshownIdsReason } from './recordIds';
import type { SortedIssuePoint } from './issuesListReplies';
import {
  candidateShares, issueCandidates, issuesListSortPrompt, type IssueCandidate, type PromptHeads,
} from './issuesListSortPrompt';

export type SortedPoint = { title: string; workstream: string; same?: { finding: string } | { point: number } };
type Sorted = Map<number, SortedPoint>;
/** what a call showed: the findings by id, the points by their place in the list */
type Shown = { findings: Set<string>; points: Set<number> };
export type AskSort = (
  input: { model: string; prompt: string }, unusable: (text: string) => boolean | string,
) => Promise<SortedIssuePoint[]>;
type Deps = {
  findings: { id: string; title: string; text?: string }[];
  points: { text: string }[];
  workstreams: readonly string[];
  /** how the prompt names the findings and the points, when the points are not an issues list's */
  heads?: PromptHeads;
  titled?: boolean;
  /** the last reply row of each point that came back with no title, by place: kept for the failure's cause */
  untitled?: Map<number, string>;
  fast: string;
  /** what a call is sized to fill, and the most the service takes */
  budget: number;
  limit: number;
};

const clean = (said: unknown) => oneLine(String(said ?? ''));
/** the place a label like "P3" names, 0-based; `P03` and `p 3` name the same place */
const placeIn = (said: unknown) => {
  const label = /^P\s*(\d+)$/i.exec(clean(said));
  return label ? +label[1] - 1 : undefined;
};

/** the findings and points a call shows: the part's own points and one share of the candidates (#1162) */
function shownIn(mine: number[], share: IssueCandidate[]): Shown {
  return {
    findings: new Set(share.flatMap((c) => (c.kind === 'finding' ? [c.id] : []))),
    points: new Set([...mine, ...share.flatMap((c) => (c.kind === 'point' ? [c.k] : []))]),
  };
}

/** what point `k` repeats: an earlier point, or a finding by its id, exactly, among those its call showed (#1162) */
function sameOf(shown: Shown, said: unknown, k: number): SortedPoint['same'] {
  const at = placeIn(said);
  if (at !== undefined) return at >= 0 && at < k && shown.points.has(at) ? { point: at } : undefined;
  return typeof said === 'string' && shown.findings.has(said) ? { finding: said } : undefined;
}

/** what a row's "same" names, as the reason to ask again reads it; a label of a point not before it is no id */
const namedBy = (row: Record<string, unknown>) => {
  const at = placeIn(row.same);
  if (at === undefined) return row.same;
  const place = at + 1;
  return at < (int(row.p) ?? 0) - 1 ? `P${place}` : `P${place} (not an earlier point)`;
};

/**
 * An issues-list reply whose "same" names a finding or an earlier point its call did not show, asked again (#1162);
 * none ("") is no id
 */
const sameUnusable = (shown: Shown) => (text: string) => {
  const rows = list(json<{ points?: unknown }>(text, 'points')?.points).filter(isObject);
  const named = rows.filter((row) => clean(row.same) !== '').map(namedBy);
  const places = [...shown.points].map((k) => `P${k + 1}`);
  return unshownIdsReason(text, [...shown.findings, ...places], named);
};

/** Keep a usable reply row, preserving the first model title verbatim (#1215). */
function keepRow(sorted: Sorted, d: Deps, shown: Shown, row: SortedIssuePoint, k: number): boolean {
  const title = d.titled && typeof row.title === 'string' && row.title.trim() ? row.title : '';
  const same = sameOf(shown, row.same, k);
  const had = sorted.get(k);
  // Any point may end up making its own finding (a person can keep a match apart in the preview), so every point
  // needs a title. A row without one is left for the existing partial-reply retry.
  if (d.titled && !title && !had) {
    d.untitled?.set(k, JSON.stringify(row));
    return false;
  }
  d.untitled?.delete(k);
  // none of the firm's: left blank for a person, as a new finding's is (decisions)
  const workstream = workstreamOf(row.workstream, d.workstreams);
  if (!had) {
    sorted.set(k, { title, workstream, ...(same ? { same } : {}) });
    return true;
  }
  if (!had.workstream && workstream) had.workstream = workstream;
  if (!had.same && same) had.same = same;
  return true;
}

/** the points of `asked` that no usable row of a reply kept: asked again by the caller */
function keepRows(sorted: Sorted, d: Deps, shown: Shown, rows: SortedIssuePoint[], asked: number[]) {
  const left = new Set(asked);
  for (const row of rows) {
    const k = (int(row?.p) ?? 0) - 1;
    if (!left.has(k)) continue;
    if (keepRow(sorted, d, shown, row, k)) left.delete(k);
  }
  return left;
}

/** the sorter of an issues list: `sort(part, halves)` fills `sorted` for the part's points; false when some stay out */
export function issuesListSorter(d: Deps, sorted: Sorted, askSort: AskSort) {
  const tokens = (mine: number[], share: IssueCandidate[]) => tokensOf(issuesListSortPrompt(d, mine, share));

  /** one call: the share beside the part's own points, asking about `asked` of them; those left out are asked again */
  async function answer(mine: number[], share: IssueCandidate[], asked: number[], halves: number): Promise<boolean> {
    const shown = shownIn(mine, share);
    const prompt = issuesListSortPrompt(d, mine, share, asked);
    const rows = await askSort({ model: d.fast, prompt }, sameUnusable(shown));
    const left = keepRows(sorted, d, shown, rows, asked);
    if (!left.size) return true;
    // a reply cut off, or one that left points out: those points are asked again, half as many at a time
    if (halves <= 0) return false;
    const again = [...left];
    const half = Math.ceil(again.length / 2);
    if (!(await answer(mine, share, again.slice(0, half), halves - 1))) return false;
    return again.length > half ? answer(mine, share, again.slice(half), halves - 1) : true;
  }

  async function sort(mine: number[], halves: number, budget = d.budget, refused?: unknown): Promise<boolean> {
    const halved = async () => {
      const half = Math.ceil(mine.length / 2);
      const first = await sort(mine.slice(0, half), halves, budget, refused);
      return first && sort(mine.slice(half), halves, budget, refused);
    };
    // one point alone that no call takes ends the import with the service's own refusal when there was one
    const smaller = () => (mine.length > 1 ? halved() : Promise.reject(refused ?? tooLong(TOO_LONG_ASK)));
    const room = budget - tokens(mine, []);
    // points that alone fill the budget are asked about in fewer; one that does is asked with a candidate at a time
    if (room < 0 && mine.length > 1) return halved();
    if (room < 0 && tokens(mine, []) > d.limit) return Promise.reject(refused ?? tooLong(TOO_LONG_ASK));
    const shares = candidateShares(issueCandidates(d.findings, d.points, mine), Math.max(room, 0));
    // little room beside the points is met by asking about fewer of them
    if (mine.length > 1 && shares.length > 1 && room < budget / 4) return halved();
    if (shares.some((share) => share.length === 1 && tokens(mine, share) > d.limit)) return smaller();
    try {
      for (const share of shares) if (!(await answer(mine, share, mine, halves))) return false;
      return true;
    } catch (error) {
      // the service refused a call counted to fit: the same points in smaller shares, then fewer points; one point
      // alone with a candidate at a time that is refused ends the import with the refusal
      if (!isTooLong(error)) throw error;
      if (room <= 0 && mine.length === 1) return Promise.reject(error);
      return sort(mine, halves, Math.floor(budget / 2), error);
    }
  }
  return sort;
}
