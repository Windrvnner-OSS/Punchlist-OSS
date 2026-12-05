// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { keepImportedLog, logOf } from '../../src/app/qaLog';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { prepareImport } from '../../src/domain/importExport';
import { fail } from '../../src/domain/result';
import { windowCatalog } from '../../src/app/windowCatalog';
import { dealQuestions, qaChanged } from '../../src/app/state';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { importedLog, PATH } from './qaLogFixture';

it.each(['public catalog', 'window'] as const)('%s marks only the named questions seen', async (route) => {
  const app = recoveryApp();
  const { store } = app;
  try {
    const dealId = await recoveryDeal(app);
    expect(await keepImportedLog(store, dealId, { ...importedLog, path: PATH })).toMatchObject({ ok: true });
    const rows = Array.from({ length: 9 }, (_, index) => [String(index + 1), `Question ${index + 1}`, '']);
    const prepared = prepareImport(rows, importedLog.mapping);
    expect(await store.dispatch(ImportQuestions, { dealId, rows: prepared.rows }, { quiet: true }))
      .toMatchObject({ ok: true });
    const questions = dealQuestions(store.get(), dealId).filter(({ n }) => [4, 7, 9].includes(n));
    expect(questions.map(({ n }) => n)).toEqual([4, 7, 9]);
    const changed = Object.fromEntries(questions.map(({ id }) => [id, { response: 'Previous response' }]));
    const markUpdate = async (at: string) => {
      const log = logOf(store, dealId)!;
      expect(await store.dispatch(RecordQaLogExport, {
        dealId, name: log.name, last: { at, by: '', archive: '', sent: {}, changed },
      }, { quiet: true })).toMatchObject({ ok: true });
    };
    const marks = () => questions.map(({ id }) => qaChanged(store.get(), store.get().questions[id]));
    await markUpdate('2026-11-15T10:00:00.000Z');
    expect(marks()).toEqual([['response'], ['response'], ['response']]);
    const catalog = route === 'window'
      ? windowCatalog(store) : createCatalogSession(store, { kind: 'desktop' });
    const markSeen = () => catalog.dispatch({
      name: 'MarkQuestionsSeen', input: { dealId, questions: [questions[0].id, questions[2].id] },
    });
    const refusal = fail({ kind: 'failed', message: 'Preferences unavailable' });
    vi.spyOn(store, 'savePrefs').mockReturnValueOnce(refusal);
    expect(await markSeen()).toEqual(refusal);
    expect(marks()).toEqual([['response'], ['response'], ['response']]);
    expect(await markSeen()).toMatchObject({ ok: true });
    expect(marks()).toEqual([[], ['response'], []]);
    await markUpdate('2026-11-15T10:01:00.000Z');
    expect(marks()).toEqual([['response'], ['response'], ['response']]);
  } finally {
    store.closing();
    await app.repo.close();
  }
});
