// The issues-list sort call's prompt (#1162, #1026): every point and finding shown in full, the findings and the
// earlier points in shares that fit the call, as LangChain's split_list_of_docs keeps whole items (B11).
import { foldWhitespace, oneLine } from '../domain/whitespace';
import { issuesListPrompt } from './fencedPrompts';
import { asRecord } from './documentData';
import { control } from '../control';

/** a finding as an issues-list call shows it in full: its title, then its words */
const findingWithText = (f: { title: string; text?: string }) =>
  `${foldWhitespace(f.title)}${f.text ? `: ${oneLine(f.text)}` : ''}`;

/** what a point may repeat beyond the part's own points: a finding by its id, or an earlier point by its place */
export type IssueCandidate = { kind: 'finding'; id: string; text: string } | { kind: 'point'; k: number; text: string };

/** the findings, then the earlier points that are not the part's own: each whole, to be split into shares */
export function issueCandidates(
  findings: { id: string; title: string; text?: string }[], points: { text: string }[], mine: number[],
): IssueCandidate[] {
  const own = new Set(mine);
  const earlier = points.slice(0, mine[mine.length - 1] + 1)
    .map((p, k): IssueCandidate => ({ kind: 'point', k, text: p.text }))
    .filter((c) => c.kind === 'point' && !own.has(c.k));
  const whole = findings.map((f): IssueCandidate => ({ kind: 'finding', id: f.id, text: findingWithText(f) }));
  return [...whole, ...earlier];
}

/** a point as the prompt shows it: its place in the list, which is no saved record (#1162) */
const pointLine = (k: number, text: string) => `P${k + 1}: ${text}`;

/** what a candidate takes of the prompt, as shown; unrounded, so a share's sum is not over-counted */
export const candidateTokens = (c: IssueCandidate) =>
  `${c.kind === 'finding' ? asRecord(c.id, c.text) : pointLine(c.k, c.text)}\n`.length / control.limits.charsPerToken;

/**
 * The candidates cut into shares that each fit `room`, whole items in order; a share holds at least one, so one too
 * big for the room is left to the caller to refuse. No candidates: one empty share, the call still made.
 */
export function candidateShares(all: IssueCandidate[], room: number): IssueCandidate[][] {
  const shares: IssueCandidate[][] = [[]];
  let used = 0;
  for (const c of all) {
    const tokens = candidateTokens(c);
    const share = shares[shares.length - 1];
    if (share.length && used + tokens > room) {
      shares.push([c]);
      used = tokens;
      continue;
    }
    share.push(c);
    used += tokens;
  }
  return shares;
}

/** how the prompt names the findings and the points, when the points are not an issues list's */
export type PromptHeads = { findings: string; points: string };

/** the sort prompt: the part's own points `mine` whole, a share of the candidates, and the points `asked` */
export function issuesListSortPrompt(
  c: { points: { text: string }[]; workstreams: readonly string[]; heads?: PromptHeads; titled?: boolean },
  mine: number[], share: IssueCandidate[],
  asked: number[] = mine,
): string {
  const findings = share.flatMap((s) => (s.kind === 'finding' ? [{ id: s.id, text: s.text }] : []));
  const lines = [...mine, ...share.flatMap((s) => (s.kind === 'point' ? [s.k] : []))]
    .sort((a, b) => a - b).map((k) => pointLine(k, c.points[k].text));
  // the whole list is asked about, or the points named: the same words whichever share is shown, so counted once
  const label = asked.length === c.points.length ? 'the points' : `points ${asked.map((k) => `P${k + 1}`).join(', ')}`;
  return issuesListPrompt(
    c.heads?.findings ?? 'These are the findings already raised on a deal', findings,
    c.heads?.points ?? 'These are points of an issues list brought in', lines, label, c.workstreams, c.titled === true,
  );
}
