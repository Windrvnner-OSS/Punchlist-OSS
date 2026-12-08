// The issues-list sort call's prompt, by level of detail (#1162, #1026): what it shows of the findings and the points.
import { foldWhitespace, oneLine } from '../domain/whitespace';
import { issuesListPrompt, withoutMarks } from './fencedPrompts';

/** a finding as an issues-list call shows it in full: its title, then its words */
export const findingWithText = (f: { title: string; text?: string }) =>
  `${foldWhitespace(f.title)}${f.text ? `: ${oneLine(withoutMarks(f.text))}` : ''}`;
/** a point's first twelve words, for a point not asked about in a call */
const openingWords = (t: string) => {
  const words = t.split(' ');
  return words.length > 12 ? `${words.slice(0, 12).join(' ')}…` : t;
};
/** what an issues-list sort call says of the findings it shows, by level of detail and the share of them (#1162) */
const findingsHeadFor = (level: number, share: [number, number] | undefined, total: number) => {
  const head = 'These are the findings already raised on a deal';
  if (level >= 3) return `${head}, ${share![1] - share![0]} of ${total}, by their titles`;
  return level >= 2 ? `${head}, by their titles` : head;
};
/** the issues-list sort prompt for the points `mine`, at a level of detail: fuller levels first (#1162) */
export function issuesListSortPrompt(
  c: {
    findings: { id: string }[]; titles: string[]; fs: string[]; points: { text: string }[];
    workstreams: readonly string[];
  },
  mine: number[], level: number, share?: [number, number],
): string {
  const upto = mine[mine.length - 1] + 1;
  const own = new Set(mine);
  // each finding by its id (#1162)
  const byId = (t: string, k: number) => ({ id: c.findings[k].id, text: t });
  const shown = level >= 3
    ? c.titles.slice(share![0], share![1]).map((t, k) => byId(t, share![0] + k))
    : (level >= 2 ? c.titles : c.fs).map(byId);
  const pointsHead = `These are points of an issues list brought in${level >= 1 && upto > mine.length
    ? ', those not asked about here by their opening words' : ''}`;
  // a point read from the list is no saved record: it keeps its per-prompt label (#1162)
  const pointLines = Array.from({ length: upto }, (_, k) => k)
    .map((k) => `P${k + 1}: ${level === 0 || own.has(k) ? c.points[k].text : openingWords(c.points[k].text)}`);
  const asked = mine.length === upto ? 'the points' : `points ${mine.map((k) => `P${k + 1}`).join(', ')}`;
  const findingsHead = findingsHeadFor(level, share, c.titles.length);
  return issuesListPrompt(findingsHead, shown, pointsHead, pointLines, asked, c.workstreams);
}
