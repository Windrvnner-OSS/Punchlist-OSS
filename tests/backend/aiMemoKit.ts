import { scaleMemoInput } from '../fixtures/memoScale';
import { deal, FA, finding, setup, TS, type Call } from './aiKit';
import { recordMatches } from './reviewKit';

export const memoWrite = (call: Call) => call.prompt.includes('Write up this risk on the deal');
export const memoDeal = { ...scaleMemoInput.deal, name: 'Sample transaction', counterparty: '' };
export const lockUp = {
  ...scaleMemoInput.findings.find(({ title }) => title.startsWith('Lock-up ratio'))!,
  body: ['The draft uses a 1.25x ratio. [1]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
};
export const testPeriod = {
  ...scaleMemoInput.findings.find(({ title }) => title.startsWith('Distribution test'))!,
  body: ['The draft uses a six-month period. [1]'], sources: [{ doc: TS.name, loc: 'p. 3', docId: TS.docId }],
};
const memoEvidence = new Map([lockUp, testPeriod].map((record) => [record.id, record]));
export const memoFindings = scaleMemoInput.findings.map((record) => memoEvidence.get(record.id) ?? record);
export const openMemoFindings = memoFindings.filter(({ status }) => status === 'open');
export const closedFinding = memoFindings.find(({ status }) => status === 'closed')!;
export const unratedFinding = openMemoFindings.at(-1)!;
export const distributionRisk = {
  title: 'Distribution terms differ from the term sheet', findings: [lockUp.id, testPeriod.id],
};

export async function setupMemoReplies(
  groups: unknown[], write: (call: Call, attempt: number) => unknown = () => ({}), high: string[] = [],
) {
  let writes = 0;
  const byId = new Map(openMemoFindings.slice(0, -1).map(({ id }) => [id, 'Low']));
  for (const id of high) byId.set(id, 'High');
  byId.set(lockUp.id, 'High');
  byId.delete(testPeriod.id);
  const standIn = setup((call) => {
    if (call.prompt.startsWith('Rate each of these open findings')) {
      const ids = recordMatches(call.prompt).map((match) => match[1]);
      const ratings = ids.filter((id) => byId.has(id)).map((id) => ({ id, rating: byId.get(id) }));
      // The model omits this rating on the first pass and supplies it when asked again.
      if (ids.includes(testPeriod.id)) byId.set(testPeriod.id, 'Medium');
      return { ratings };
    }
    if (call.prompt.startsWith('These are the open findings on a deal, each with')) return { risks: groups };
    if (memoWrite(call)) return write(call, ++writes);
    return { paragraphs: ['The deal finances a solar project.'], sources: [] };
  }, { d1: [FA, TS] });
  await deal(standIn.repo, 'd1', memoDeal.name);
  for (const { id, title, workstream, status, body, sources } of memoFindings) {
    await finding(standIn.repo, id, title, { workstream, status, body, sources });
  }
  return standIn;
}
