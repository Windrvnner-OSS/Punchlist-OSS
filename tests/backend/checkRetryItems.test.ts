// @vitest-environment node
/**
 * A retry of a check turn that named an id it was not given carries the items again (#1665): a turn refused inside a
 * kept conversation is asked again as a new conversation, in full, so the model sees every item under its own id.
 */
import { describe, expect, it } from 'vitest';
import { asRecords } from '../../src/backend/documentData';
import { idsNotGiven } from '../../src/backend/recordIds';
import type { TalkAsk } from '../../src/backend/agentKit';
import { agent, kitWith, question, answerOf } from './agentCheckToolsKit';
import { recordsIn } from './reviewKit';

const itemId = (n: number) => `i_${n.toString(16).padStart(24, '0')}`;

async function retried(count: number) {
  const items = Array.from({ length: count }, (_, n) => ({ id: itemId(n), text: `Checklist point ${n}` }));
  const reason = idsNotGiven([itemId(count + 1)]) as string;
  const sent: TalkAsk[] = [];
  const talk = async (input: TalkAsk) => {
    sent.push(input);
    // the first turn searches; the second, inside its kept conversation, names an id it was not given
    if (sent.length === 1) return { reply: { tool: 'find', query: 'credit' }, conversation: 'c1' };
    if (sent.length === 2) throw Object.assign(new Error('refused'), { reason });
    return { reply: answerOf(...items.map((it) => ({ id: it.id, result: 'gap' }))), conversation: 'c2' };
  };
  const { kit } = kitWith(() => null, { talk, retries: () => 2, toolMode: () => 'inline' } as never);
  const message = `Check each item.\n\n${asRecords(items)}`;
  await agent(kit).check(question({ message, items: items.map((it) => it.id) }));
  return { sent, items, reason };
}

describe.each([4, 2000])('a check of %i items that named an id it was not given', (count) => {
  it('is asked again in a new conversation that holds every item under its own id, with the reason', async () => {
    const { sent, items, reason } = await retried(count);
    expect(sent).toHaveLength(3);
    expect(sent[1].conversation).toBe('c1');
    expect(sent[2].conversation).toBeUndefined();
    expect(sent[2].reason).toBe(reason);
    expect(recordsIn(sent[2].prompt).map((r) => r.tag)).toEqual(items.map((it) => it.id));
  });
});
