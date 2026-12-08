import { roomPath } from '../../src/backend/roomPath';
import { agentReads, doc, recordsIn, type Call } from './reviewKit';

export const CREDIT = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
export const NOTICE = doc(2, 'Waiver letter.pdf', { summary: 'Letter about a waiver.' });
/** shares the words "lock-up" and "differs" with the finding below, and the agent never opens it */
export const WORDY = doc(3, 'Lock-up differs memo.pdf', {
  summary: 'Lock-up differs between drafts.', keywords: ['lock-up'],
});
export const TITLE = 'Lock-up differs';
export const SOURCES = [{ doc: CREDIT.name, loc: 'p. 14', docId: CREDIT.docId }];
export const isRecheck = (c: Call) => c.prompt.includes('was raised on the deal earlier');

/** a stand-in agent that reads `docs` for a finding's recheck and answers; for anything else, as usual */
export function agentThatReads(recs: Parameters<typeof agentReads>[0], docs: string[]) {
  const usual = agentReads(recs);
  let id: string | undefined;
  return (c: Call) => {
    const turn = Number(/This is turn (\d+) of/.exec(c.prompt)?.[1]);
    if (turn === 1) id = isRecheck(c) ? recordsIn(c.prompt)[0]?.tag : undefined;
    if (!id) return usual(c);
    const group = docs.slice((turn - 1) * 8, turn * 8);
    if (group.length) {
      const rooms = Object.values(recs).flat();
      return { tool: 'read', docs: group.map((name) => roomPath(rooms.find((r) => r.name === name)!)) };
    }
    return { items: [{ id, result: 'ok' }] };
  };
}
