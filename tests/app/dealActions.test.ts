import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The deal memo, deal brief, open gaps, checklist standing, ask and answer check are catalog actions (#1625).
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CATALOG } from '../fixtures/catalogEntries';
import { Ask } from '../../src/app/actions/ask';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { OpenGaps } from '../../src/app/actions/openGaps';
import { dealFindings } from '../../src/app/state';
import { ownFilesId } from '../../src/domain/model';
import { type Failure, ok } from '../../src/domain/result';
import { emptyDeal, largeDeal, make, refusal } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const LOST: Failure = { kind: 'unreachable', message: 'The model service cannot be reached' };
const down = async () => ({ ok: false as const, error: LOST });
/** A stand-in answer that keeps what it was asked. */
const recordingAnswer = (seen: unknown[]) => async (input: unknown) => {
  seen.push(input);
  return ok({ text: 'x', sources: [] });
};

/** These catalog actions need no confirmation. */
describe('the catalog entries', () => {
  it.each([
    ['MakeDealMemo', MakeDealMemo],
    ['DealBrief', DealBrief],
    ['OpenGaps', OpenGaps],
    ['ChecklistStanding', ChecklistStanding],
    ['CheckAnswer', CheckAnswer],
  ])('%s is a catalog action that requires no confirmation', (name, action) => {
    expect(CATALOG.find((entry) => entry.name === name)).toBe(action);
    expect(action).toMatchObject({ kind: 'action', confirms: false });
  });
});

describe('the deal brief action', () => {
  it('returns the brief as paragraphs for a deal with 150 findings', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const open = dealFindings(made.store.get(), dealId).filter((finding) => finding.status === 'open').length;
    const result = await DealBrief.run(made.store, { dealId });
    expect(result.ok && result.value.paragraphs).toHaveLength(1);
    expect(result.ok && result.value.paragraphs[0]).toContain(`${open} findings in the documents need attention`);
  });

  it('returns no paragraphs for a deal with nothing open', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    expect(await DealBrief.run(made.store, { dealId })).toEqual(ok({ paragraphs: [] }));
  });

  it('passes a lost connection through unchanged, and returns a failed result for a throw', async () => {
    const made = make({ ai: { dealBrief: down } });
    const dealId = await emptyDeal(made);
    expect(refusal(await DealBrief.run(made.store, { dealId }))).toEqual(LOST);
    made.store.services.ai.dealBrief = async () => { throw new Error('boom'); };
    expect(refusal(await DealBrief.run(made.store, { dealId }))).toEqual({ kind: 'failed', message: 'boom' });
  });
});

describe('the open gaps action', () => {
  it('returns open checklist gaps and records them on Store refresh', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = await made.store.services.ai.checklist!(dealId);
    const gaps = rows.ok
      ? rows.value.filter((row) => row.result === 'gap').map((row) => ({ id: row.id, title: row.text }))
      : [];
    expect(gaps.length).toBeGreaterThan(0);
    expect(await OpenGaps.run(made.store, { dealId })).toEqual(ok(gaps));
    await made.store.refreshGaps(dealId);
    expect(made.store.get().gaps[dealId]).toEqual(gaps);
  });

  it('returns the connection failure unchanged and preserves the last gaps on Store refresh', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    await made.store.refreshGaps(dealId);
    const before = made.store.get().gaps[dealId];
    made.store.services.ai.gaps = down;
    expect(refusal(await OpenGaps.run(made.store, { dealId }))).toEqual(LOST);
    await made.store.refreshGaps(dealId);
    expect(made.store.get().gaps[dealId]).toEqual(before);
    expect(made.store.get().net.down).toBe(true);
  });

  it('returns a failed result when the service throws', async () => {
    const made = make({ ai: { gaps: async () => { throw new Error('boom'); } } });
    const dealId = await emptyDeal(made);
    expect(refusal(await OpenGaps.run(made.store, { dealId }))).toEqual({ kind: 'failed', message: 'boom' });
  });
});

describe('the checklist standing action', () => {
  it('returns every item with its result and the sources that settled it', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const result = await ChecklistStanding.run(made.store, { dealId });
    expectOk(result);
    if (!result.ok) return;
    expect(result.value.total).toBeGreaterThan(20);
    const settled = result.value.items.filter((row) => row.result === 'satisfied');
    expect(settled.length).toBeGreaterThan(0);
    expect(settled.every((row) => (row.sources ?? []).length > 0)).toBe(true);
    expect(result.value.items.some((row) => row.result === 'gap')).toBe(true);
    await made.store.refreshChecklist(dealId);
    expect(made.store.get().checklists[dealId]).toHaveLength(result.value.total);
  });

  it('refuses when the checklist service is absent and leaves the Store checklist unset', async () => {
    const made = make({ ai: { checklist: undefined } });
    const dealId = await largeDeal(made);
    expect(refusal(await ChecklistStanding.run(made.store, { dealId }))).toMatchObject({ kind: 'rejected' });
    await made.store.refreshChecklist(dealId);
    expect(made.store.get().checklists[dealId]).toBeUndefined();
  });

  it('returns the connection failure unchanged and marks the Store checklist failed', async () => {
    const made = make({ ai: { checklist: down } });
    const dealId = await largeDeal(made);
    expect(refusal(await ChecklistStanding.run(made.store, { dealId }))).toEqual(LOST);
    await made.store.refreshChecklist(dealId);
    expect(made.store.get().checklists[dealId]).toBe('failed');
  });
});

describe('the check everything action', () => {
  it('records the check result and a later failure in Store state without a toast', async () => {
    const sample = { size: 10, overturned: 2 };
    const unchecked = { items: 3, findings: 1 };
    const summary = {
      at: null,
      sample,
      unchecked,
      offerDeep: true,
      checklistItems: 20,
      itemsInRound: 20,
      findingsInRound: 12,
      toReassess: 2,
      newFindings: 0,
    };
    const made = make({ ai: { checkAll: async () => ok(summary) } });
    const { store } = made;
    const dealId = await emptyDeal(made);
    const toasts = store.get().ui.toasts;
    expect(refusal(await CheckEverything.run(store, { dealId }))).toMatchObject({
      kind: 'failed',
      reason: 'incomplete',
      unchecked,
      standing: [],
    });
    const checked = store.get().checks[dealId];
    expect(checked).toEqual({
      at: null, offerDeep: sample, left: { ...unchecked, changed: false, at: expect.any(String) }, failedAt: null,
    });
    store.services.ai.checkAll = down;
    expect(refusal(await CheckEverything.run(store, { dealId }))).toEqual(LOST);
    expect(store.get().checks[dealId]).toEqual({ ...checked, failedAt: expect.any(String) });
    expect(store.get().ui.toasts).toEqual(toasts);
  });
});

describe('the ask action', () => {
  it('answers a question on a deal with 2,000 questions and 150 findings, with its sources', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const result = await Ask.run(made.store, { dealId, message: 'What is the position on the lock-up?' });
    expectOk(result);
    if (!result.ok) return;
    expect(result.value.text).toContain('The closest support in the data room');
    expect(Array.isArray(result.value.sources)).toBe(true);
  });

  it('asks the model for the named deal with the person’s default model and no history', async () => {
    const seen: any[] = [];
    const made = make({ ai: { answer: recordingAnswer(seen) } });
    const dealId = await largeDeal(made);
    await Ask.run(made.store, { dealId, message: 'Q' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ dealId, message: 'Q', history: [], model: 'standard' });
    expect(seen[0].dealIds).toBeUndefined();
  });

  it('across deals searches only the person’s deals, with their files and default tier', async () => {
    const seen: any[] = [];
    const made = make({ ai: { answer: recordingAnswer(seen) } });
    const first = await emptyDeal(made);
    const state = made.store.get();
    const foreign = { ...state.deals[first], id: 'foreign', name: 'Contoso' };
    state.deals[foreign.id] = foreign;
    made.store.setPrefs({ model: 'deep' });
    await Ask.run(made.store, { message: 'Which deal has the larger reserve?' });
    expect(seen).toHaveLength(1);
    expect(seen[0].dealId).toBeUndefined();
    expect(seen[0]).toMatchObject({ dealIds: [first], files: ownFilesId(state.user!.name), model: 'deep' });
  });

  it('refreshes the cached documents after an answer, and not when the answer throws', async () => {
    const made = make({ ai: { answer: recordingAnswer([]) } });
    const dealId = await largeDeal(made);
    const touched = vi.spyOn(made.store, 'touchCached');
    await Ask.run(made.store, { dealId, message: 'Q' });
    expect(touched).toHaveBeenCalledTimes(1);
    made.store.services.ai.answer = async () => { throw new Error('boom'); };
    expect(refusal(await Ask.run(made.store, { dealId, message: 'Q' }))).toEqual({ kind: 'failed', message: 'boom' });
    expect(touched).toHaveBeenCalledTimes(1);
  });

  it('passes the conversation fields on as given', async () => {
    const seen: any[] = [];
    const made = make({ ai: { answer: recordingAnswer(seen) } });
    const dealId = await largeDeal(made);
    const history = [{ role: 'me' as const, text: 'Earlier' }, { role: 'ai' as const, text: 'Reply' }];
    const thread = {
      id: 'thread', model: 'deep', tokens: 100, opened: [{ dealId, docId: 'doc1', listed: true }],
      questions: ['q1'], calls: ['call1'],
    };
    const input = { dealId, message: 'Q', history, model: 'deep', findingId: 'f1', runId: 'run1', conversation: 'c1',
      thread };
    await Ask.run(made.store, input);
    expect(seen[0]).toMatchObject(input);
  });

  it('passes a lost connection through unchanged, and returns a failed result for a throw', async () => {
    const made = make({ ai: { answer: down } });
    const dealId = await emptyDeal(made);
    expect(refusal(await Ask.run(made.store, { dealId, message: 'Q' }))).toEqual(LOST);
    made.store.services.ai.answer = async () => { throw new Error('boom'); };
    expect(refusal(await Ask.run(made.store, { dealId, message: 'Q' }))).toEqual({ kind: 'failed', message: 'boom' });
  });

  it('rejects an input with no message', () => {
    expect(Ask.input.safeParse({ dealId: 'd1' }).success).toBe(false);
    expect(Ask.input.safeParse({ message: 'Q' }).success).toBe(true);
  });
});

describe('the answer check action', () => {
  const question = 'Does the facility agreement set the lock-up ratio at 1.25x?';

  it('says whether an answer addresses a question: yes, partly, no', async ({ onTestFinished }) => {
    const made = make();
    const dealId = await largeDeal(made);
    const session = createCatalogSession(made.store);
    onTestFinished(() => session.dispose());
    const check = (answer: string) => session.dispatch({ name: 'CheckAnswer', input: { dealId, question, answer } });
    const result = (verdict: string) => ok({ kind: 'action', data: { verdict } });
    expect(await check('The facility agreement sets the lock-up ratio at 1.25x.')).toMatchObject(result('yes'));
    expect(await check('The facility agreement set it.')).toMatchObject(result('partly'));
    expect(await check('Weather is mild.')).toMatchObject(result('no'));
  });

  it('refuses when the backend cannot check an answer', async () => {
    const made = make({ ai: { addresses: undefined } });
    const dealId = await emptyDeal(made);
    const result = await CheckAnswer.run(made.store, { dealId, question, answer: 'A' });
    expect(refusal(result)).toMatchObject({ kind: 'rejected' });
  });

  it('passes a lost connection through unchanged, and returns a failed result for a throw', async () => {
    const made = make({ ai: { addresses: down } });
    const dealId = await emptyDeal(made);
    expect(refusal(await CheckAnswer.run(made.store, { dealId, question, answer: 'A' }))).toEqual(LOST);
    made.store.services.ai.addresses = async () => { throw new Error('boom'); };
    const refused = refusal(await CheckAnswer.run(made.store, { dealId, question, answer: 'A' }));
    expect(refused).toEqual({ kind: 'failed', message: 'boom' });
  });

  it('rejects an input with no answer', () => {
    expect(CheckAnswer.input.safeParse({ dealId: 'd1', question }).success).toBe(false);
  });
});
