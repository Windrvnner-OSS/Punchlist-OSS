// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { hostServices } from '../../src/host/runtime';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { fixture, processTimeout } from './hostLifecycleHarness';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

test('hosted exports refuse a destination alias into the working folder', async () => {
  const options = fixture();
  const { workPath } = options.install.places();
  const alias = path.join(options.home, 'export-alias');
  const work = nodeFolder(workPath);
  fs.symlinkSync(workPath, alias, 'junction');
  const destination = path.join(alias, 'questions.csv');
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    const fileSystem = host.active()!.store.services.fs;
    const result = await fileSystem.writePath!(destination, Buffer.from('question'));
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(workPath) } });
    expect(result).toMatchObject({ error: { message: expect.stringContaining(destination) } });
    expect(work.read('questions.csv')).toBeNull();
  } finally {
    await host.close();
  }
}, processTimeout);

test('the Q&A log service refuses to create a workbook under the team records', async () => {
  const options = fixture();
  const alias = path.join(options.home, 'qa-alias');
  fs.symlinkSync(options.folder, alias, 'junction');
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    const logs = host.active()!.backend.qaLogs;
    const result = await logs.create({ folder: alias, file: 'questions.csv', bytes: Buffer.from('question') });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(options.folder) } });
    expect(result).toMatchObject({ error: { message: expect.stringContaining(alias) } });
    expect(nodeFolder(options.folder).read('questions.csv')).toBeNull();
  } finally {
    await host.close();
  }
}, processTimeout);
