import { cutOff } from '../../src/backend/limits';
import { doc, itemsIn, OK, type Call, type setup } from './reviewKit';

export const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'borrower', 'lender', 'margin'] });
export const TS = doc(2, 'Term sheet.pdf', { pages: 12, words: ['term', 'sheet', 'margin', 'facility'] });
export const room = () => ({ d1: [FA, TS] });
export const items = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: `c${index + 1}`,
  text: `Checklist point ${index + 1} about the credit agreement`,
}));
/** A call that settles items on documents, unlike the agent turns that find them. */
export const isCheck = (p: string) => p.includes('Check each of these checklist items')
  && !p.includes('Find the documents that settle each one yourself');

/** The fast agent flags every item for the standard model to settle. */
export const flagAll = () => 'finding' as const;
/** A checklist of n broad items. */
export const listOf = (n: number) => () => ({ broad: items(n), product: [], sector: [] });
/** the standard reply that passes every item it is asked about */
export const okReply = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

export type Mode = 'flagged' | 'silent';

/** For matching calls, cut replies longer than cap characters. */
export function capped(
  fixture: ReturnType<typeof setup>, cap: number, mode: Mode, which: (prompt: string) => boolean = () => true,
) {
  const complete = fixture.svc.complete.bind(fixture.svc);
  const cut = { n: 0 };
  fixture.svc.complete = async (input) => {
    const reply = await complete(input);
    if (!which(input.prompt) || reply.length <= cap) return reply;
    cut.n++;
    const prefix = reply.slice(0, cap);
    if (mode === 'flagged') throw cutOff('cut off', prefix);
    return prefix;
  };
  return cut;
}

/** The chat model requests an indexed search before the fixture reads or cites a margin document. */
export function searchForMargin(reply: (call: Call) => unknown) {
  return (call: Call) => {
    const isAgentTurn = call.system?.includes('You work in turns');
    const alreadySearched = call.prompt.includes('You searched documents for “margin”');
    if (isAgentTurn && !alreadySearched) {
      return { tool: 'search', what: 'documents', query: 'margin' };
    }
    return reply(call);
  };
}
