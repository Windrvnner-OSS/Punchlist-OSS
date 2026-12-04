import { exportQaLog } from '../app/qaLogWriteFixture';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { SetQaLogFolder } from '../../src/app/commands/qaLogs';
import { logOf, updateQaLog } from '../../src/app/qaLog';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { asideFixtureName } from '../backend/qaLogWorkingFiles';
import { fixture, gate, processTimeout } from './hostLifecycleHarness';
import { durableQuestion, hasHostOffice, seedWorkbook } from './hostWorkData';

function replacementWorkbook(home: string, log: Awaited<ReturnType<typeof seedWorkbook>>['log']) {
  const original = readFileSync(path.join(log.folder, log.file));
  const edited = editXlsx(original, log.sheet, [{ kind: 'cell', row: 1, col: 2, value: 'Replacement response' }]);
  const folder = path.join(home, 'replacement');
  mkdirSync(folder);
  const replacement = path.join(folder, log.file);
  writeFileSync(replacement, edited);
  const keptName = asideFixtureName(log.file).replace(/\.old$/, '.left');
  const kept = path.join(log.folder, keptName);
  writeFileSync(kept, edited);
  return { original, edited, folder, replacement, kept };
}

function expectOriginalArchive(folder: string, original: Buffer, edited: Uint8Array) {
  const archive = path.join(folder, '01. Archive');
  const files = readdirSync(archive);
  const kept = files.find((file) => file.includes('saved meanwhile'))!;
  expect(readFileSync(path.join(archive, kept))).toEqual(Buffer.from(edited));
  const previous = files.find((file) => file !== kept)!;
  expect(readFileSync(path.join(archive, previous))).toEqual(original);
}

const workbookCases = test.skipIf(!hasHostOffice);

workbookCases.each(['update', 'export'])('%s settles the original workbook after reassociation', async (kind) => {
  const options = fixture();
  const { input, log, logs, lenderQuestion, read } = await seedWorkbook(options);
  const { dealId, questionId } = input;
  const { original, edited, folder, replacement, kept } = replacementWorkbook(options.home, log);
  const saved = gate<void>();
  const release = gate<void>();
  const host = resultValue(await startHost({
    ...options,
    storeServices: (backend) => ({
      ...hostServices(backend), qaLogs: { ...logs, async save(request) {
        const result = await logs.save(request);
        saved.resolve();
        await release.promise;
        return result;
      } },
    }),
  }));
  try {
    const { backend, store } = host.active()!;
    const run = kind === 'update' ? updateQaLog(store, dealId) : exportQaLog(store, dealId);
    await Promise.race([saved.promise, run.then((outcome) => {
      throw new Error(`Workbook operation ended before saving: ${JSON.stringify(outcome)}`);
    })]);
    resultValue(await store.dispatch(SetQaLogFolder, { dealId, name: log.name, folder }));
    const linked = logOf(store, dealId);
    expect(linked?.last).toBeDefined();
    release.resolve();
    const outcome = await run;
    expect(outcome).toEqual(kind === 'update' ? { kind: 'canceled', logChanged: true, unmerged: 1 }
      : { ok: true, value: { status: 'canceled', logChanged: true }, unmerged: 1 });
    expect(readFileSync(replacement)).toEqual(Buffer.from(edited));
    expect(resultValue(await read()).rows[0][2]).toBe('App response');
    expect(existsSync(kept)).toBe(false);
    expectOriginalArchive(log.folder, original, edited);
    expect(logOf(store, dealId)).toEqual(linked);
    const durableDeal = resultValue(await backend.repo.get('deal', dealId));
    expect(durableDeal?.envelope.data).toMatchObject({ qaLogs: [linked] });
    expect((await durableQuestion(options, questionId)).response).toBe('App response');
    expect((await durableQuestion(options, lenderQuestion)).response).toBe('');
  } finally {
    release.resolve();
    await host.close();
  }
}, processTimeout);
