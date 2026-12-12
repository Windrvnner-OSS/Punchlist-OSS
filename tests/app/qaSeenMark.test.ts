// @vitest-environment node
import { diligenceQuestions } from '../backend/dealList';
import { expect, it, vi } from 'vitest';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { keepImportedLog, logOf } from '../../src/app/qaLog';
import { lastLogWrite } from '../../src/app/qaLogCommit';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { prepareImport } from '../../src/domain/importExport';
import { dealQuestions, qaChanged } from '../../src/app/state';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { importedLog, PATH } from './qaLogFixture';

it('the hosted catalog marks only the named questions seen', async () => {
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
    const catalog = createCatalogSession(store);
    const markSeen = () => catalog.dispatch({
      name: 'MarkQuestionsSeen', input: { dealId, questions: [questions[0].id, questions[2].id] },
    });
    const local = store.services.local;
    const blocked = { qaSeen: { [questions[2].id]: { saved: 'unreadable mark' } } };
    expect(local.write('prefs', blocked)).toMatchObject({ ok: true });
    expect(await markSeen()).toMatchObject({ ok: false });
    expect(marks()).toEqual([['response'], ['response'], ['response']]);
    expect(local.read('prefs')).toEqual(blocked);
    expect(local.write('prefs', {})).toMatchObject({ ok: true });
    expect(await markSeen()).toMatchObject({ ok: true });
    expect(marks()).toEqual([[], ['response'], []]);
    await markUpdate('2026-11-15T10:01:00.000Z');
    expect(marks()).toEqual([['response'], ['response'], ['response']]);
  } finally {
    store.closing();
    await app.repo.close();
  }
});

/** A deal of 2,000 questions whose log holds a recorded update that changed every response. */
async function updatedLog() {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  expect(await keepImportedLog(store, dealId, { ...importedLog, path: PATH })).toMatchObject({ ok: true });
  const rows = diligenceQuestions().slice(0, 2_000).map((text, index) => [String(index + 1), text, '']);
  const prepared = prepareImport(rows, importedLog.mapping);
  expect(await store.dispatch(ImportQuestions, { dealId, rows: prepared.rows }, { quiet: true }))
    .toMatchObject({ ok: true });
  const questions = dealQuestions(store.get(), dealId);
  const changed = Object.fromEntries(questions.map(({ id }) => [id, { response: 'Previous response' }]));
  const record = async (extra: { version?: string } = {}) => {
    const log = logOf(store, dealId)!;
    const last = { at: '2026-11-15T10:00:00.000Z', by: '', archive: '', sent: {}, changed, ...extra };
    expect(await store.dispatch(RecordQaLogExport, { dealId, name: log.name, last }, { quiet: true }))
      .toMatchObject({ ok: true });
  };
  const marked = () => questions.filter(({ id }) => qaChanged(store.get(), store.get().questions[id]).length);
  return { app, store, dealId, questions, record, marked };
}

const scaleTimeout = { timeout: 10_000 };

it('marks 2,000 questions in one save and distinguishes updates stamped at the same time', scaleTimeout, async () => {
  const { app, store, dealId, questions, record, marked } = await updatedLog();
  try {
    await record();
    expect(questions).toHaveLength(2_000);
    const first = logOf(store, dealId)!.last!.version;
    expect(first).toEqual(expect.any(String));
    const write = vi.spyOn(store.services.local, 'write');
    const versions = new Set([store.get().prefs.qaSeen]);
    const stop = store.subscribe(({ prefs }) => versions.add(prefs.qaSeen));
    try {
      const catalog = createCatalogSession(store);
      const input = { dealId, questions: questions.map(({ id }) => id) };
      expect(await catalog.dispatch({ name: 'MarkQuestionsSeen', input })).toMatchObject({ ok: true });
      expect(marked()).toHaveLength(0);
      expect(await catalog.dispatch({ name: 'MarkQuestionsSeen', input })).toMatchObject({ ok: true });
      expect(write.mock.calls.filter(([key]) => key === 'prefs')).toHaveLength(1);
      expect(versions.size).toBe(2);
    } finally {
      stop();
    }
    await record();
    expect(logOf(store, dealId)!.last!.version).not.toBe(first);
    expect(marked()).toHaveLength(questions.length);
  } finally {
    store.closing();
    await app.repo.close();
  }
});

it('an update that carries the version of the last one keeps the questions already seen', scaleTimeout, async () => {
  const { app, store, dealId, questions, record, marked } = await updatedLog();
  try {
    await record();
    const { version } = logOf(store, dealId)!.last!;
    const catalog = createCatalogSession(store);
    await catalog.dispatch({ name: 'MarkQuestionsSeen', input: { dealId, questions: [questions[0].id] } });
    await record({ version });
    expect(logOf(store, dealId)!.last!.version).toBe(version);
    expect(marked()).toHaveLength(questions.length - 1);
  } finally {
    store.closing();
    await app.repo.close();
  }
});

it('a retried take keeps the last update\'s marks and version; a new update does not', scaleTimeout, async () => {
  const { app, store, dealId, questions, record } = await updatedLog();
  try {
    await record();
    const log = logOf(store, dealId)!;
    const saved = { archive: 'Log 2026-11-15.csv', stamp: 'saved', added: 0, answered: 0, updated: 0, sent: {} };
    const retried = lastLogWrite(store, log, saved, {}, {}, 0, true, []);
    expect(retried).toMatchObject({ version: log.last!.version, at: log.last!.at, changed: log.last!.changed });
    const changed = { [questions[0].id]: { response: 'Previous response' } };
    const fresh = lastLogWrite(store, log, saved, {}, changed, 0, true, []);
    expect(fresh).not.toHaveProperty('version');
    expect(fresh.changed).toEqual(changed);
  } finally {
    store.closing();
    await app.repo.close();
  }
});
