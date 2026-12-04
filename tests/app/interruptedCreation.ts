import { CreateQuestion } from '../../src/app/commands/questions';
import { copyRecoveryDisk, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

export async function interruptedCreation() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const hold = holdRecoveryWrite(app, (transaction) => operationWrite(transaction, 'CreateQuestion', 'succeeded'));
  const saving = app.store.dispatch(CreateQuestion, { dealId, text: 'Request the executed waiver.' });
  await hold.entered;
  const saved = copyRecoveryDisk(app.saved);
  hold.release();
  await saving;
  app.store.closing();
  await app.repo.close();
  return { saved, dealId };
}
