// @vitest-environment node
// The first poll after a log is linked finds the file exactly as the app wrote it, so it starts no update. Otherwise a
// person's `log --retry` can meet that poll's update in flight and be refused as busy.
import { expectOk } from '../expectOk';
import { afterEach, expect, it, vi } from 'vitest';
import { startLog } from '../../src/app/qaLog';
import { watchQaLogs } from '../../src/app/qaLogWatch';
import { control } from '../../src/control';
import { files } from './qaLogFixture';
import { recoveryApp, recoveryDeal, type RecoveryApp } from './recoveryKit';

const apps: RecoveryApp[] = [];
let stop = () => {};

afterEach(async () => {
  stop();
  vi.useRealTimers();
  for (const { store, repo } of apps.splice(0)) {
    store.closing();
    await repo.close();
  }
});

it('starts no update on the first poll after linking a new log', async () => {
  const app = recoveryApp();
  apps.push(app);
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const sheet = files();
  store.services.qaLogs = sheet.f;
  expectOk(await startLog(store, dealId, 'X:\\Deals\\Proseware\\Q&A'));
  vi.useFakeTimers();
  stop = watchQaLogs(store);
  await vi.advanceTimersByTimeAsync(control.timings.logRetryEvery);
  expect(sheet.reads).toHaveLength(0);
  expect(sheet.saves).toHaveLength(0);
});
