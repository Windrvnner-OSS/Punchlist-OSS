// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { refuse, toAQuestion } from '../adapters/memRepo';
import { deal, make } from './conversationsKit';

test('a window draft request retries its durable reply under the original operation without another model call', async () => {
  const draft = vi.fn(async () => ok({ status: 'found' as const, text: 'Signed agreement', sources: [] }));
  const { store, repo } = make({ ai: { draft } });
  let restore = () => {};
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    Object.assign(store.replyWait, { first: 10, max: 30 });
    restore = refuse(repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'),
      () => Object.assign(new Error('Write unavailable'), { code: 'EIO' }));
    const request = { name: 'RequestQuestionDraft', input: { dealId, questionId } };
    const catalog = windowCatalog(store);
    const started = resultValue(await catalog.dispatch(request));
    if (started.kind !== 'command') throw new Error('Expected a draft request');
    const { opId } = started;
    await store.settled(opId);
    await vi.waitFor(() => expect(store.hasKeptReply(opId)).toBe(true));
    expect(store.get().questions[questionId].draft?.status).toBe('failed');

    restore();
    expect(resultValue(await catalog.dispatch(request))).toMatchObject({ kind: 'command', opId });
    await vi.waitFor(() => expect(store.get().questions[questionId].draft).toMatchObject({
      status: 'found', text: 'Signed agreement', opId,
    }));
    expect(draft).toHaveBeenCalledTimes(1);
  } finally {
    restore();
    await store.quiesce();
  }
});
