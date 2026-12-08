// @vitest-environment node
// #2009: a chat that waits for its answer ends the answer, as Stop does (`ai.stop(runId)`), when its caller's
// connection closes or the host starts to close, and keeps what the agent had found. A --no-wait chat outlives its
// request.
import { describe, expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok, resultValue } from '../../src/domain/result';
import { make } from './conversationsKit';
import { inRequest } from './stopStandIn';

/** A model whose answer is held until `ai.stop(runId)` releases it with what it has found so far. */
function heldAnswer() {
  const stopped: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const answer = vi.fn(async () => {
    await held;
    return ok({ text: 'Partial answer.', sources: [] });
  });
  const stop = vi.fn(async (runId: string) => {
    stopped.push(runId);
    release();
    return ok(true);
  });
  return { answer, stop, stopped, release };
}

async function chatting(model: ReturnType<typeof heldAnswer>) {
  const { store } = make({ ai: { answer: model.answer, stop: model.stop } });
  await store.boot();
  return createCatalogSession(store).dispatch;
}

const ask = { name: 'Chat', input: { allDeals: true, message: 'What changed?' } };
const noWait = { name: 'Chat', input: { allDeals: true, message: 'What changed?', wait: false } };
const answerStarted = (model: ReturnType<typeof heldAnswer>) =>
  vi.waitFor(() => expect(model.answer).toHaveBeenCalled());

describe('a chat stopped by its request', () => {
  it('ends a waiting answer through ai.stop and keeps the partial reply when the connection closes', async () => {
    const model = heldAnswer();
    const dispatch = await chatting(model);
    const connection = new AbortController();
    const reply = inRequest(connection, () => dispatch(ask));
    await answerStarted(model);
    expect(model.stop).not.toHaveBeenCalled();
    connection.abort();
    const data = resultValue(await reply);
    expect(model.stopped).toHaveLength(1);
    expect(data).toMatchObject({ data: { state: 'done', text: 'Partial answer.' } });
  });

  it('ends a waiting answer when the host starts to close', async () => {
    const model = heldAnswer();
    const dispatch = await chatting(model);
    const connection = new AbortController();
    const host = new AbortController();
    const request = new AbortController();
    const reply = inRequest(request, () => dispatch(ask));
    // the request scope is its caller's connection joined with the host closing (src/host/lifecycle.ts)
    AbortSignal.any([connection.signal, host.signal]).addEventListener('abort', () => request.abort());
    await answerStarted(model);
    host.abort();
    expect(resultValue(await reply)).toMatchObject({ data: { state: 'done', text: 'Partial answer.' } });
    expect(model.stopped).toHaveLength(1);
  });

  it('ends a waiting answer when the connection closed before the answer started', async () => {
    const model = heldAnswer();
    const dispatch = await chatting(model);
    const connection = new AbortController();
    connection.abort();
    const reply = await inRequest(connection, () => dispatch(ask));
    expect(model.stop).toHaveBeenCalledTimes(1);
    expect(reply.ok).toBe(true);
  });

  it('leaves a finished answer alone when the connection closes after it', async () => {
    const model = heldAnswer();
    model.release();
    const dispatch = await chatting(model);
    const connection = new AbortController();
    expect((await inRequest(connection, () => dispatch(ask))).ok).toBe(true);
    connection.abort();
    expect(model.stop).not.toHaveBeenCalled();
  });

  it('does not stop a --no-wait answer when its connection closes', async () => {
    const model = heldAnswer();
    const dispatch = await chatting(model);
    const connection = new AbortController();
    const reply = await inRequest(connection, () => dispatch(noWait));
    expect(resultValue(reply)).toMatchObject({ data: { state: 'answering' } });
    connection.abort();
    model.release();
    await vi.waitFor(() => expect(model.answer).toHaveBeenCalled());
    expect(model.stop).not.toHaveBeenCalled();
  });
});

/** A model whose first answer fails at the provider; the retry's answer is held as `heldAnswer`'s is. */
function failingThenHeld() {
  const model = heldAnswer();
  const held = model.answer.getMockImplementation()!;
  model.answer.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'The provider said 500' }));
  model.answer.mockImplementation(held);
  return model;
}

const retry = (wait: boolean) => ({ name: 'Chat', input: { allDeals: true, retry: true, wait } });

describe('a chat retry stopped by its request', () => {
  it('ends a waiting retry through ai.stop and keeps the partial reply when the connection closes', async () => {
    const model = failingThenHeld();
    const dispatch = await chatting(model);
    expect(resultValue(await dispatch(ask))).toMatchObject({ data: { state: 'failed' } });
    const connection = new AbortController();
    const reply = inRequest(connection, () => dispatch(retry(true)));
    await vi.waitFor(() => expect(model.answer).toHaveBeenCalledTimes(2));
    connection.abort();
    expect(resultValue(await reply)).toMatchObject({ data: { state: 'done', text: 'Partial answer.' } });
    expect(model.stopped).toHaveLength(1);
  });

  it('ends a waiting retry when the connection closed before the retry started', async () => {
    const model = failingThenHeld();
    const dispatch = await chatting(model);
    expect(resultValue(await dispatch(ask))).toMatchObject({ data: { state: 'failed' } });
    const connection = new AbortController();
    connection.abort();
    const reply = await inRequest(connection, () => dispatch(retry(true)));
    expect(resultValue(reply)).toMatchObject({ data: { state: 'done', text: 'Partial answer.' } });
    expect(model.stopped).toHaveLength(1);
  });

  it('does not stop a --no-wait retry when its connection closes', async () => {
    const model = failingThenHeld();
    const dispatch = await chatting(model);
    expect(resultValue(await dispatch(ask))).toMatchObject({ data: { state: 'failed' } });
    const connection = new AbortController();
    expect((await inRequest(connection, () => dispatch(retry(false)))).ok).toBe(true);
    connection.abort();
    await vi.waitFor(() => expect(model.answer).toHaveBeenCalledTimes(2));
    model.release();
    expect(model.stop).not.toHaveBeenCalled();
  });
});

const askAgain = { name: 'Chat', input: { allDeals: true, continue: true, message: 'And since then?' } };
const pendingReplies = (store: { get(): { threads: Record<string, { role: string; state: string }[]> } }) =>
  Object.values(store.get().threads).flat().filter((message) => message.role === 'ai' && message.state === 'pending');

describe('a chat stopped while its answer waits for an earlier one', () => {
  it('asks no model for a queued answer whose caller left, and leaves the earlier answer running', async () => {
    const model = heldAnswer();
    const { store } = make({ ai: { answer: model.answer, stop: model.stop } });
    await store.boot();
    const dispatch = createCatalogSession(store).dispatch;
    const first = inRequest(new AbortController(), () => dispatch(ask));
    await answerStarted(model);
    const second = new AbortController();
    const queued = inRequest(second, () => dispatch(askAgain));
    await vi.waitFor(() => expect(pendingReplies(store)).toHaveLength(2));
    second.abort();
    expect(model.stop).not.toHaveBeenCalled();
    model.release();
    expect(resultValue(await first)).toMatchObject({ data: { state: 'done', text: 'Partial answer.' } });
    expect(await queued).toMatchObject({ ok: false, error: { reason: 'stopped' } });
    expect(model.answer).toHaveBeenCalledTimes(1);
    // the question is kept with a failed reply, so Retry asks it again
    expect(resultValue(await dispatch(retry(true)))).toMatchObject({ data: { state: 'done' } });
    expect(model.answer).toHaveBeenCalledTimes(2);
  });
});
