// @vitest-environment node
// The stand-in model and helpers shared by the issues-list reading tests (issuesListAi, issuesListTitles).
import { setup, Mem, type Call } from './reviewKit';
import { cutOff } from '../../src/backend/limits';

export type P = { n: string; text: string };
export const isRead = (c: Call) => c.prompt.includes('is an issues list');
export const isSort = (c: Call) => c.prompt.startsWith('These are the findings already raised');
export const POINTS = Array.from({ length: 164 }, (_, k) =>
  `Clause ${k + 1}.${k % 7} should be changed to the agreed position ${k * 3}.`);
export const LIST: P[] = POINTS.map((text, k) => ({ n: String(k + 1), text }));
export const FINDINGS = Array.from({ length: 126 }, (_, index) => ({
  id: `f${index}`, title: `Finding ${index} on the credit agreement`, text: `What finding ${index} says. [2019]`,
}));
/** point (0-based) → what it repeats: 23 findings and 4 earlier points */
export const SAME = new Map<number, string>([
  ...Array.from({ length: 23 }, (_, k) => [k * 7, `f${k * 5}`] as [number, string]),
  [60, 'P26'], [79, 'P30'], [103, 'P62'], [141, 'P113'],
]);
export const doc = { doc: 'Issues List – Sponsor counsel (Nov 14).pdf', docId: 'doc_0123456789abcdef01234567' };
export const rec = [{ docId: doc.docId, name: doc.doc }] as never;
export const pointsAsked = (c: Call) => {
  const named = /For each of points ([P\d, ]+):/.exec(c.prompt);
  return named
    ? named[1].split(', ').map((x) => +x.slice(1))
    : [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => +m[1]);
};
export const modelTitle = (p: number) => p === 7 ? '  P7: Covenant timing\t' : `Point ${p} title`;

/** the sorter: titles every point asked about, and says what it repeats */
export function sorter(o: { cutSortOver?: number; skip?: number } = {}) {
  return (c: Call) => {
    const asked = pointsAsked(c);
    if (o.cutSortOver && asked.length > o.cutSortOver) throw Object.assign(new Error('cut off'), { code: 'cutoff' });
    // a finding the call does not show (another share's) is not named (#1162)
    const sameAs = (p: number) => {
      const said = SAME.get(p - 1) ?? '';
      return /^f\d/.test(said) && !c.prompt.includes(`BEGIN DOCUMENT TEXT ${said}\n`) ? '' : said;
    };
    const workstream = (p: number) => (p % 2 ? 'légal' : 'Financial');
    const row = (p: number) => ({ p, title: modelTitle(p), workstream: workstream(p), same: sameAs(p) });
    return { points: asked.filter((p) => p !== o.skip).map(row) };
  };
}
/**
 * The stand-in model for the list L. The read gives every point in one reply (`edit` changes what it sends, `cut`
 * cuts it off at the length limit); the sorter titles points and says what each repeats.
 */
export type Opts = {
  edit?: (pts: P[]) => unknown;
  cut?: boolean;
  sort?: (c: Call) => unknown;
};
export function stand(L: P[], o: Opts = {}) {
  return (c: Call) => {
    if (isSort(c)) return (o.sort ?? sorter())(c);
    if (!isRead(c)) return {};
    if (o.cut) throw cutOff('cut off', '{"points":[{"n":"1","text":"A complete point."},{"n":"2"');
    return o.edit ? o.edit(L) : { points: L };
  };
}
export const plain = (len: number, label = (k: number) => `${k + 1}.`) => Array.from({ length: len }, (_, k) => ({
  n: label(k), text: `Point ${k + 1} raises clause ${k} of the agreement here.`,
}));
export const ask = (s: ReturnType<typeof setup>) => s.ai.issuesList!({
  dealId: 'd1', doc, findings: FINDINGS, workstreams: ['Legal', 'Financial'],
});
export const issueSetup = (script: (c: Call) => unknown, retries?: number) =>
  setup(script, { d1: rec }, { shared: new Mem(), installId: 'pc', retry: { retries, sleep: async () => {} } });
export const read = async (script: (c: Call) => unknown, retries?: number) => {
  const s = issueSetup(script, retries);
  const r = await ask(s);
  return { r, s, n: r.ok ? r.value.points.length : r.error.message, reads: s.calls.filter(isRead) };
};
