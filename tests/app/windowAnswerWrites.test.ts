// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { addToSources } from '../../src/app/attachments';
import { AttachDocumentToFinding, CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import { applyShownAnswer } from '../../src/app/shownAnswer';
import type { Message } from '../../src/app/state';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';
import { beforeCommit } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';

test('refuses stale replacement and an answer from another conversation', async () => {
  const { store, repo } = make();
  try {
    const dealId = await deal(store);
    const foreign = await deal(store, 'Foreign');
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'The question' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'Existing response' }));
    const question = () => store.get().questions[questionId];
    const conversation = convKey({ kind: 'deal', dealId });
    const other = convKey({ kind: 'deal', dealId: foreign });
    const answer: Message = {
      id: 'answer', at: question().updatedAt, role: 'ai', state: 'done', text: 'Shown answer',
      sources: [{ docId: 'report', doc: 'Report.pdf', loc: 'p. 1' }],
    };
    store.setThread(conversation, [answer]);
    store.setThread(other, [answer]);
    const input = { dealId, questionId, text: answer.text, sources: answer.sources ?? [], over: question().response };
    const base = { conversation, answerId: answer.id, linkedFinding: null };
    const request = { name: 'UseAsResponse', input, base } as const;
    const session = windowCatalog(store);
    const journal = await repo.list('op');
    expect(await session.dispatch({ ...request, base: { ...base, conversation: other } })).toMatchObject({ ok: false });
    store.setThread(conversation, [{ ...answer, text: 'Regenerated answer' }]);
    expect(await session.dispatch(request)).toMatchObject({ ok: false });
    store.setThread(conversation, [{ ...answer, sources: [] }]);
    expect(await applyShownAnswer(store, request)).toMatchObject({ ok: false });
    expect(store.get().ui.toasts.filter(({ text }) => text === 'The answer changed')).toHaveLength(1);
    expect(await repo.list('op')).toEqual(journal);
    expect(question().response).toBe(input.over);
    store.setThread(conversation, [answer]);
    const outcome = resultValue(await session.dispatch(request));
    expect(outcome.kind).toBe('command');
    expect(question()).toMatchObject({ response: answer.text, provenance: { sources: answer.sources } });
    if (outcome.kind !== 'command') throw new Error('Expected a response write');
    expect((await store.undo(outcome.opId)).ok).toBe(true);
    expect(question().response).toBe(input.over);
  } finally {
    await store.quiesce();
  }
});

test('attaches the selected source once to the owning finding', async () => {
  const { store, repo } = make();
  try {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    const file = { doc: 'Attachment.pdf', docId: 'attached-file' };
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    const journal = await repo.list('op');
    expect(await addToSources(store, other, findingId, file)).toMatchObject({ ok: false });
    expect(await repo.list('op')).toEqual(journal);
    const result = resultValue(await addToSources(store, dealId, findingId, file));
    expect(dispatch).toHaveBeenCalledWith({
      name: 'AttachDocumentToFinding', input: { dealId, findingId, ...file },
    });
    await addToSources(store, dealId, findingId, file);
    expect(store.get().findings[findingId].sources).toEqual([{ ...file, loc: '' }]);
    expect(result.opId).toBeTruthy();
    expect((await store.undo(result.opId)).ok).toBe(true);
    expect(store.get().findings[findingId].sources).toEqual([]);
  } finally {
    await store.quiesce();
  }
});

test('refuses a source write queued when the window retires', async () => {
  const { store, repo } = make();
  const held = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    beforeCommit(repo, 'EditFinding', async () => {
      held.resolve();
      await release.promise;
    });
    const editing = store.dispatch(EditFinding, { dealId, findingId, title: 'Edited', workstream: 'Legal', body: [] });
    await held.promise;
    const targets = vi.spyOn(AttachDocumentToFinding, 'targets');
    const attaching = addToSources(store, dealId, findingId, { doc: 'Attachment.pdf', docId: 'attached-file' });
    try {
      await vi.waitFor(() => expect(targets).toHaveBeenCalled());
      retireWindowCatalog(store);
      release.resolve();
      resultValue(await editing);
      expect(await attaching).toMatchObject({ ok: false });
      expect(store.get().findings[findingId].sources).toEqual([]);
    } finally {
      targets.mockRestore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});
