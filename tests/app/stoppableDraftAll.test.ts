// @vitest-environment node
// #2009: a draft all confirmed by a request ends with that request. Its in-flight drafts end, no new one starts, every
// draft finished before the stop is kept, and the next draft all drafts only the rest. The stop is the existing
// batch stop (`stopDraftAll`), reached from the request's stop scope.
import { describe, expect, it } from 'vitest';
import { MemoryFailures } from '../adapters/failures';
import { eligibleForDraft } from '../../src/app/actions/draftAll';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { currentStopSignal, tokenHolder } from '../../src/backend/signInToken';
import { fail, ok, resultValue } from '../../src/domain/result';
import { DRAFT_ENDED } from '../../src/app/draftEnded';
import { deferred } from '../fixtures/deferred';
import { largeDeal, make } from './dealKit';

const FINISHED_BEFORE_STOP = 37;
const holder = tokenHolder({ waitMs: 0, token: 'k' });
const found = () => ok({ status: 'found' as const, text: 'Per the lease', sources: [] });

/** A model that drafts the first `finishing` questions at once and holds every later call until its stop. */
function modelFinishing(finishing: number) {
  const model = { started: 0, held: 0, stoppedBy: undefined as unknown, heldFour: deferred<void>() };
  const draft = async () => {
    if (++model.started <= finishing) return found();
    const stop = currentStopSignal()!;
    if (++model.held === 4) model.heldFour.resolve();
    await new Promise<void>((done) => stop.addEventListener('abort', () => done(), { once: true }));
    model.stoppedBy = stop.reason;
    // a real connector reports a call its stop cut as the service not reached, marked as the stop's
    return fail({ kind: 'unreachable', reason: 'stopped', message: 'The model call was aborted' });
  };
  return { model, draft };
}

async function approvedBatch(made: ReturnType<typeof make>, dealId: string) {
  const peer = createCatalogSession(made.store);
  const connection = new AbortController();
  const host = new AbortController();
  const inRequest = <T,>(run: () => Promise<T>) =>
    holder.withRequest(AbortSignal.any([connection.signal, host.signal]), run);
  const value = resultValue(await inRequest(() => peer.dispatch({ name: 'DraftAll', input: { dealId } })));
  if (value.kind !== 'confirmation') throw new Error('Expected a confirmation');
  const confirm = () => inRequest(() => peer.confirm(value.receipt, { kind: 'approve' }));
  return { connection, host, confirm };
}

const draftsOf = (made: ReturnType<typeof make>, dealId: string, status: string) =>
  dealQuestions(made.store.get(), dealId).filter((question) => question.draft?.status === status);

describe('draft all stopped by its request', { timeout: 120_000 }, () => {
  for (const closing of ['connection', 'host'] as const) {
    it(`ends in-flight drafts, keeps finished ones and frees the batch when the ${closing} closes`, async () => {
      const { model, draft } = modelFinishing(FINISHED_BEFORE_STOP);
      const made = make({ ai: { draft } });
      const failures = new MemoryFailures();
      made.store.services.failures = failures;
      const dealId = await largeDeal(made);
      const batch = await approvedBatch(made, dealId);
      const confirmed = batch.confirm();
      await model.heldFour.promise;
      expect(made.store.get().activity.batch?.done).toBe(FINISHED_BEFORE_STOP);
      (closing === 'connection' ? batch.connection : batch.host).abort(new Error(`The ${closing} closed`));
      expect((await confirmed).ok).toBe(true);
      expect(model.started).toBe(FINISHED_BEFORE_STOP + 4);
      expect(draftsOf(made, dealId, 'found')).toHaveLength(FINISHED_BEFORE_STOP);
      const ended = draftsOf(made, dealId, 'failed');
      expect(ended).toHaveLength(4);
      const reason = `${DRAFT_ENDED}: The ${closing} closed`;
      expect(ended.every((question) => question.draft?.error === reason)).toBe(true);
      expect(failures.read()).toEqual([]);
      expect(made.store.get().activity.batch).toBeNull();
    });
  }

  it('drafts only the questions the stopped batch left when draft all runs again', async () => {
    const { model, draft } = modelFinishing(FINISHED_BEFORE_STOP);
    const made = make({ ai: { draft } });
    const dealId = await largeDeal(made);
    const batch = await approvedBatch(made, dealId);
    const confirmed = batch.confirm();
    await model.heldFour.promise;
    batch.connection.abort();
    await confirmed;
    const eligible = dealQuestions(made.store.get(), dealId).filter(eligibleForDraft).length;
    expect(eligible).toBe(2000 - FINISHED_BEFORE_STOP);
    let again = 0;
    made.store.services.ai.draft = (async () => {
      again++;
      return found();
    }) as never;
    const second = await approvedBatch(made, dealId);
    expect((await second.confirm()).ok).toBe(true);
    expect(again).toBe(eligible);
    expect(draftsOf(made, dealId, 'found')).toHaveLength(2000);
  });

  it('starts nothing when the stop lands before the batch starts', async () => {
    const { model, draft } = modelFinishing(0);
    const made = make({ ai: { draft } });
    const dealId = await largeDeal(made);
    const batch = await approvedBatch(made, dealId);
    batch.connection.abort(new Error('The connection closed'));
    // #2009: a batch whose caller already stopped is not admitted: the stopped failure, and no draft is asked for
    expect(await batch.confirm())
      .toEqual({ ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The connection closed' } });
    expect(model.started).toBe(0);
    expect(made.store.get().activity.batch).toBeNull();
    expect(draftsOf(made, dealId, 'pending')).toHaveLength(0);
  });

  it('leaves a finished batch as it is when the stop lands after it', async () => {
    const made = make({ ai: { draft: async () => found() } });
    const dealId = await largeDeal(made);
    const batch = await approvedBatch(made, dealId);
    expect((await batch.confirm()).ok).toBe(true);
    batch.connection.abort();
    expect(draftsOf(made, dealId, 'found')).toHaveLength(2000);
    expect(made.store.get().activity.batch).toBeNull();
  });
});
