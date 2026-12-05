// @vitest-environment node
// An action on a deal that is not in the store is refused as not found and starts nothing (#1642).
import { describe, expect, it } from 'vitest';
import { Chat } from '../../src/app/actions/chat';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { DraftAll } from '../../src/app/actions/draftAll';
import { OpenGaps } from '../../src/app/actions/openGaps';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

const NOT_FOUND = { ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' } };

/** A stand-in model call that records that it was made. */
const recording = (calls: string[], name: string) => async () => {
  calls.push(name);
  return ok([] as never);
};

describe('an action on an unknown deal', () => {
  it.each([
    ['CheckEverything', CheckEverything, 'checkAll', {}],
    ['DealBrief', DealBrief, 'dealBrief', {}],
    ['OpenGaps', OpenGaps, 'gaps', {}],
    ['ChecklistStanding', ChecklistStanding, 'checklist', {}],
    ['CheckAnswer', CheckAnswer, 'addresses', { question: 'Q', answer: 'A' }],
    ['Chat', Chat, 'answer', { message: 'Why?' }],
  ] as const)('%s is not found and asks the model nothing', async (_name, action, method, extra) => {
    const calls: string[] = [];
    const made = make({ ai: { [method]: recording(calls, method) } });
    await made.store.boot();
    const result = await (action as any).run(made.store, { dealId: 'missing', ...extra });
    expect(result).toEqual(NOT_FOUND);
    expect(calls).toEqual([]);
    expect(made.store.get().checks.missing).toBeUndefined();
  });

  it('DraftAll is not found and starts no batch', async () => {
    const made = make();
    await made.store.boot();
    expect(await DraftAll.run(made.store, { dealId: 'missing' })).toEqual(NOT_FOUND);
  });

  it('Chat from Home still asks across deals', async () => {
    const calls: string[] = [];
    const made = make({ ai: { answer: recording(calls, 'answer') } });
    await made.store.boot();
    await Chat.run(made.store, { allDeals: true, message: 'Why?' });
    expect(calls).toEqual(['answer']);
  });
});
