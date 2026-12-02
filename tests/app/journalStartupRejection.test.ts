import { expect, it, vi } from 'vitest';
import { fail } from '../../src/domain/result';
import { CreateQuestion } from '../../src/app/commands/questions';
import { copyRecoveryDisk, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

it.each(['rejected', 'failed result'])('offers startup Retry after a %s journal write', async (mode) => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const hold = holdRecoveryWrite(app, (tx) => operationWrite(tx, 'CreateQuestion', 'succeeded'));
  const saving = app.store.dispatch(CreateQuestion, { dealId, text: 'Request the executed waiver.' });
  await hold.entered;
  const saved = copyRecoveryDisk(app.saved);
  hold.release();
  await saving;
  app.store.closing();
  await app.repo.close();

  const reopened = recoveryApp(saved);
  try {
    const transaction = reopened.repo.transaction.bind(reopened.repo);
    const message = 'The journal could not be written';
    const write = vi.spyOn(reopened.repo, 'transaction').mockImplementation((tx) => {
      if (!operationWrite(tx, 'CreateQuestion', 'interrupted')) return transaction(tx);
      return mode === 'rejected'
        ? Promise.reject(new Error(message)) : Promise.resolve(fail({ kind: 'failed', message }));
    });
    await reopened.store.boot();
    expect(reopened.store.get().boot).toMatchObject({ stage: 'journal', error: message });
    write.mockRestore();
    await reopened.store.retryBoot();
    expect(reopened.store.get().boot.stage).toBe('ready');
    expect(reopened.store.interruptedOps()).toHaveLength(1);
  } finally {
    reopened.store.closing();
    await reopened.repo.close();
  }
});
