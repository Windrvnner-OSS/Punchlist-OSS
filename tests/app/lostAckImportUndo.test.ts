// #1425: a shared append that landed but whose acknowledgment was lost, then recovered, must still keep Undo.
import { expect, it } from 'vitest';
import { ImportQuestions, UndoLastImport, lastImport } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { expectOk } from '../expectOk';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('keeps Undo for an import whose shared append landed with a lost acknowledgment (#1425)', async () => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const { shared } = app.saved;
  const append = shared.append.bind(shared);
  const read = shared.read.bind(shared);
  shared.append = (name: string, text: string) => {
    if (!name.startsWith('changes-') || !text.includes('Lost acknowledgment')) return append(name, text);
    shared.append = append;
    append(name, text);
    shared.read = (file) => {
      if (file.startsWith('changes-')) throw new Error('EIO: readback unavailable');
      return read(file);
    };
    throw new Error('EIO: acknowledgment lost');
  };
  const rows = prepareImport([['Lost acknowledgment question']], suggestMapping(['Question'])).rows;
  const first = await app.store.dispatch(ImportQuestions, { dealId, rows }, { idempotencyKey: 'qa-import:lost' });
  expect(first.ok).toBe(false);
  shared.read = read;
  const [pending] = app.store.interruptedOps();
  expect(pending).toBeDefined();
  const retried = await app.store.retryOp(pending.id);
  expectOk(retried, JSON.stringify(!retried.ok && retried.error));
  expect(dealQuestions(app.store.get(), dealId)).toHaveLength(1);
  const [imported] = Object.values(app.store.get().ops).filter((op) => op.command === 'ImportQuestions');
  expect(imported.inverse).toBeDefined();
  expect(lastImport(app.store.get(), dealId)).toBeDefined();
  const undone = await app.store.dispatch(UndoLastImport, { dealId });
  expectOk(undone, JSON.stringify(!undone.ok && undone.error));
  expect(dealQuestions(app.store.get(), dealId)).toHaveLength(0);
  await app.repo.close();
});
