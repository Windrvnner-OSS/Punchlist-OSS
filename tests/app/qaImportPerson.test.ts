// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { importKey, initializeKeptImports } from '../../src/app/keptImports';
import { prepareQaImport, qaSubmissionIdentity, submitQaImport, submitRetainedQaImport } from '../../src/app/qaImport';
import { dealQuestions } from '../../src/app/state';
import { readImportBytes } from '../../src/app/transfer';
import { ok } from '../../src/domain/result';
import { gate } from '../fixtures/gate';
import { choicesFor, csvFile, useKeptPort } from './qaImportKit';
import { failRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from './recoveryKit';

it.each(['retained form restore', 'journal lookup'] as const)(
  'resumes the import when the signed-in name changes spelling during %s', async (boundary) => {
    const port = await useKeptPort();
    const app = recoveryApp();
    const dealId = await recoveryDeal(app);
    const held = gate<void>();
    const entered = gate<void>();
    const question = 'When does the credit agreement mature?';
    try {
      const file = await csvFile([['Question'], [question]]);
      const read = await readImportBytes(app.store, file.name, new Uint8Array(await file.arrayBuffer()));
      if (!read.ok) throw new Error(read.error.message);
      const table = read.value;
      const choices = choicesFor(table, null);
      const { prepared } = prepareQaImport(table, choices.mapping);
      const allow = failRecoveryWrite(app, (tx) => operationWrite(tx, 'ImportQuestions', 'pending'), 'Write refused');
      try {
        expect(await submitQaImport(app.store, dealId, { table, choices }, prepared.rows)).toMatchObject({ ok: false });
      } finally {
        allow();
      }
      const submission = qaSubmissionIdentity(importKey.qa(dealId));
      if (!submission) throw new Error('The import was not retained');
      const pause = async () => {
        entered.resolve();
        await held.promise;
      };
      if (boundary === 'retained form restore') {
        const readKept = port.read.bind(port);
        vi.spyOn(port, 'read').mockImplementationOnce(async () => {
          await pause();
          return readKept();
        });
        initializeKeptImports(port);
      } else {
        const list = app.repo.list.bind(app.repo);
        vi.spyOn(app.repo, 'list').mockImplementationOnce(async (...args) => {
          await pause();
          return list(...args);
        });
      }
      const input = { dealId, submission, sheet: table.sheet, headerRow: table.headerRow, choices };
      const resuming = submitRetainedQaImport(app.store, input, () => true);
      await entered.promise;
      const session = app.store.services.session;
      const original = await session.load();
      if (!original.ok) throw new Error(original.error.message);
      vi.spyOn(session, 'load').mockResolvedValue(ok({
        ...original.value, user: { ...original.value.user, name: ' JDÓE ' },
      }));
      await app.store['reloadSession']();
      held.resolve();
      expect(await resuming).toEqual(ok(undefined));
      expect(dealQuestions(app.store.get(), dealId)).toMatchObject([{ text: question }]);
    } finally {
      held.resolve();
      app.store.closing();
      await app.repo.close();
    }
  },
);
