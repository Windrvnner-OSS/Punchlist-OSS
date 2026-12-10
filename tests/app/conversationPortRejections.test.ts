import { nestedCause } from '../fixtures/nestedFailure';
import * as dealLoading from '../../src/app/actions/loadedDeal';
import { startQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { emptyDeal, make } from './dealKit';
import { expect, it, vi } from 'vitest';
import { filesSendable } from '../../src/app/attachments';
import { stopAnswer } from '../../src/app/conversations';
import { fail, ok } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';

const failureModes = ['rejected promise', 'failed result'];

it.each(failureModes)('reports a file check %s and reads the same files again', async (mode) => {
  const { store, repo } = recoveryApp();
  try {
    const message = 'The attachment folder is unavailable';
    const failure = fail({ kind: 'failed', message, cause: nestedCause });
    const file = { doc: 'Credit agreement.pdf', docId: 'credit-agreement' };
    const check = vi.fn().mockResolvedValue(ok([]));
    if (mode === 'rejected promise') check.mockRejectedValueOnce(new Error(message));
    else check.mockResolvedValueOnce(failure);
    store.services.docs.unsendable = check;
    await expect(filesSendable(store, 'deal', [file])).resolves.toBe(false);
    const shown = mode === 'rejected promise' ? message : `${message} (${nestedCause})`;
    expect(store.get().ui.toasts.at(-1)?.text).toBe(shown);
    await expect(filesSendable(store, 'deal', [file])).resolves.toBe(true);
  } finally {
    await repo.close();
  }
});

it.each(failureModes)('reports a stop %s without changing the pending answer', async (mode) => {
  const { store, repo } = recoveryApp();
  try {
    const message = 'Could not stop the answer';
    const pending = { id: 'reply', at: '2026-11-09T16:00:00.000Z', role: 'ai', state: 'pending', text: '' } as const;
    store.setThread('all:test', [pending]);
    const stop = vi.fn();
    if (mode === 'rejected promise') stop.mockRejectedValue(new Error(message));
    else stop.mockResolvedValue(fail({ kind: 'failed', message, cause: nestedCause }));
    store.services.ai.stop = stop;
    await stopAnswer(store, pending.id);
    const shown = mode === 'rejected promise' ? message : `${message} (${nestedCause})`;
    expect(store.get().ui.toasts.at(-1)?.text).toBe(shown);
    expect(store.get().threads['all:test']).toEqual([pending]);
  } finally {
    await repo.close();
  }
});

it('shows the draft preparation failure with its cause', async () => {
  const first = make();
  const dealId = await emptyDeal(first);
  await first.store.quiesce();
  const { store } = make({ repo: first.repo });
  const message = 'Could not load the deal';
  const failure = fail({ kind: 'unreachable', message, cause: nestedCause });
  const load = vi.spyOn(dealLoading, 'loadedDeal').mockResolvedValue(failure);
  try {
    await store.boot();
    expect(store.get().dealLoad[dealId]).not.toBe('loaded');
    expect(await startQuestionDraft(store, { dealId, questionId: 'q_00000000000000000000000001' }, () => undefined))
      .toEqual(failure);
    expect(store.get().ui.toasts.at(-1)?.text).toBe(`${message} (${nestedCause})`);
  } finally {
    load.mockRestore();
    await store.quiesce();
  }
});
