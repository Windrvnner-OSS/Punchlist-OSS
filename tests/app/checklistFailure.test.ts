import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// A checklist that could not be read keeps the failed read's own text, wherever the screens say so (#1645).
import { describe, expect, it, vi } from 'vitest';
import { prepareUnresolved, submitUnresolved } from '../../src/app/addUnresolved';
import { CloseSettledQuestions } from '../../src/app/commands/closeSettled';
import { unreadChecklist } from '../../src/app/settledView';
import { fail, ok } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const GONE = 'The checklist could not be read: sheet gone';
const unreadable = async () => fail({ kind: 'failed', message: GONE });

describe('a checklist that could not be read', () => {
  it('keeps the message of the failed read, and a later read that works clears it', async () => {
    const made = make({ ai: { checklist: unreadable } });
    const dealId = await largeDeal(made);
    await made.store.refreshChecklist(dealId);
    expect(made.store.get().checklists[dealId]).toBe('failed');
    expect(made.store.get().checklistFailures[dealId]).toBe(GONE);
    expect(unreadChecklist(made.store.get(), dealId)).toBe(GONE);
    made.store.services.ai.checklist = async () => ok([]);
    await made.store.refreshChecklist(dealId);
    expect(made.store.get().checklists[dealId]).toEqual([]);
    expect(made.store.get().checklistFailures[dealId]).toBeUndefined();
  });

  it('says the lead-in only where the read gave no message', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    expect(unreadChecklist(made.store.get(), dealId)).toBe('Couldn’t load the checklist');
  });

  it('is the text Add unresolved fails with', async () => {
    const made = make({ ai: { checklist: unreadable } });
    const dealId = await largeDeal(made);
    expect(await submitUnresolved(made.store, dealId, { points: [], links: [] }))
      .toEqual({ kind: 'failed', error: { kind: 'failed', message: GONE } });
  });

  it('is the text a close of settled questions is refused with', async () => {
    const made = make({ ai: { checklist: unreadable } });
    const dealId = await largeDeal(made);
    const [questionId] = Object.keys(made.store.get().questions);
    expect(await made.store.dispatch(CloseSettledQuestions, { dealId, questionIds: [questionId] })).toMatchObject({
      ok: false,
      error: { kind: 'rejected', message: GONE, closeBlocked: { kind: 'checklist-unavailable', message: GONE } },
    });
  });

  it('is a failed preparation that says by its reason that the checklist is the cause', async () => {
    const made = make({ ai: { checklist: unreadable } });
    const dealId = await largeDeal(made);
    const prepared = await prepareUnresolved(made.store, dealId);
    expect(prepared && !prepared.ok && prepared.error)
      .toEqual({ kind: 'failed', message: GONE, reason: 'checklistUnread' });
  });
});
