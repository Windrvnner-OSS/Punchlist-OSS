import { CreateQuestion } from '../../src/app/commands/questions';
import { waitForStep } from '../deadlines';
import { copyRecoveryDisk, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

export async function interruptedCreation() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const hold = holdRecoveryWrite(app, (transaction) => operationWrite(transaction, 'CreateQuestion', 'succeeded'));
  const saving = app.store.dispatch(CreateQuestion, { dealId, text: 'Request the executed waiver.' });
  try {
    await waitForStep(hold.entered, 'the CreateQuestion save to reach the recovery barrier', 25_000);
    return { saved: copyRecoveryDisk(app.saved), dealId };
  } finally {
    hold.release();
    await saving;
    app.store.closing();
    await app.repo.close();
  }
}
