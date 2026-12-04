// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion, SetResponse, UseAsResponse } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import { applyShownAnswer, shownAnswer } from '../../src/app/shownAnswer';
import { retireWindowCatalog } from '../../src/app/windowCatalog';
import { fail, resultValue } from '../../src/domain/result';
import { Operation } from '../../src/domain/model';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';

test.each(['retirement', 'actor change', 'sign-out', 'answer replacement'] as const)(
  'refuses a queued answer after %s and leaves the prior Undo usable',
  async (change) => {
    const { store, repo } = make();
    const entered = gate<void>();
    const release = gate<void>();
    try {
      const dealId = await deal(store);
      resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
      const [questionId] = Object.keys(store.get().questions);
      const prior = resultValue(await store.dispatch(UseAsResponse, {
        dealId, questionId, text: 'Saved response', sources: [],
      }));
      const question = store.get().questions[questionId];
      const conversation = convKey({ kind: 'deal', dealId });
      const answer = {
        id: 'answer', at: question.updatedAt, role: 'ai', state: 'done', text: 'Replacement', sources: [],
      } as const;
      const message = { ...answer, sources: [] };
      store.setThread(conversation, [message]);
      const request = shownAnswer(question, conversation, message);
      const transact = repo.transaction.bind(repo);
      const storage = vi.spyOn(repo, 'transaction').mockImplementation(async (transaction) => {
        const saving = transaction.writes.some((write) => {
          const op = write.kind === 'op' && Operation.safeParse(write.data);
          return op && op.success && op.data.command === 'SetResponse' && op.data.state === 'succeeded';
        });
        if (saving) {
          entered.resolve();
          await release.promise;
          return fail({ kind: 'storageFull', message: 'Disk full' });
        }
        return transact(transaction);
      });
      const editing = store.dispatch(SetResponse, { dealId, questionId, response: 'Unpublished text' });
      await entered.promise;
      const targets = vi.spyOn(UseAsResponse, 'targets');
      const applying = applyShownAnswer(store, request);
      await vi.waitFor(() => expect(targets).toHaveBeenCalled());
      const get = store.get.bind(store);
      const actor = change === 'actor change' ? vi.spyOn(store, 'get').mockImplementation(() => ({
        ...get(), user: { name: 'Another analyst', initials: 'AA' },
      })) : undefined;
      const signOut = change === 'sign-out' ? vi.spyOn(store, 'readOnly').mockReturnValue('Signed out') : undefined;
      if (change === 'retirement') retireWindowCatalog(store);
      if (change === 'answer replacement') store.setThread(conversation, [{ ...message, text: 'New answer' }]);
      release.resolve();
      expect(await editing).toMatchObject({ ok: false });
      const expectedReason = {
        retirement: 'Catalog session is no longer available',
        'actor change': 'Sign-in changed',
        'sign-out': 'Signed out',
        'answer replacement': 'The answer changed',
      }[change];
      expect(await applying).toMatchObject({ ok: false, error: { message: expectedReason } });
      storage.mockRestore();
      actor?.mockRestore();
      signOut?.mockRestore();
      const writes = Object.values(store.get().ops).filter(({ command }) => command === 'UseAsResponse');
      expect(writes.map(({ id }) => id)).toEqual([prior.opId]);
      expect(store.get().questions[questionId].response).toBe('Saved response');
      expect(await store.undo(prior.opId)).toMatchObject({ ok: true });
      expect(store.get().questions[questionId].response).toBe('');
    } finally {
      release.resolve();
      await store.quiesce();
    }
  },
);
