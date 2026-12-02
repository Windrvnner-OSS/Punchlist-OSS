import { expect, it, vi } from 'vitest';
import { filesSendable } from '../../src/app/attachments';
import { stopAnswer } from '../../src/app/conversations';
import { ok } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';

it('leaves attachments in place when their readiness check rejects', async () => {
  const { store, repo } = recoveryApp();
  try {
    const message = 'The attachment folder is unavailable';
    const file = { doc: 'Credit agreement.pdf', docId: 'credit-agreement' };
    const chip = { ...file, name: file.doc, id: 'file', conv: 'deal:deal', dealId: 'deal', state: 'done' as const };
    store.ui({ attachments: [chip] });
    store.services.docs.unsendable = vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValue(ok([]));
    await expect(filesSendable(store, 'deal', [file])).resolves.toBe(false);
    expect(store.get().ui.attachments).toEqual([chip]);
    expect(store.get().ui.toasts.at(-1)?.text).toBe(message);
    await expect(filesSendable(store, 'deal', [file])).resolves.toBe(true);
  } finally {
    await repo.close();
  }
});

it('reports a rejected stop request without changing the pending answer', async () => {
  const { store, repo } = recoveryApp();
  try {
    const message = 'Could not stop the answer';
    const pending = { id: 'reply', at: '2026-11-09T16:00:00.000Z', role: 'ai', state: 'pending', text: '' } as const;
    store.setThread('all:test', [pending]);
    store.services.ai.stop = vi.fn().mockRejectedValue(new Error(message));
    await stopAnswer(store, pending.id);
    expect(store.get().ui.toasts.at(-1)?.text).toBe(message);
    expect(store.get().threads['all:test']).toEqual([pending]);
  } finally {
    await repo.close();
  }
});
