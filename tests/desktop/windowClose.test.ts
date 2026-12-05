// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowStorage } from '../../src/backend/windowStorage';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { processTimeout } from './hostLifecycleHarness';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-close-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('keeps the last typed field and import choice when retrying a close before the timer', async () => {
  vi.resetModules();
  const folder = nodeFolder(root, []);
  let refused = true;
  const storage = windowStorage({ ...folder, write(name, data) {
    if (refused) throw new Error('Temporarily refused');
    folder.write(name, data);
  } });
  const drafts = await import('../../src/app/keptText');
  drafts.initializeKeptText(storage.local);
  const fields = await import('../../src/app/fieldDrafts');
  const imports = await import('../../src/app/keptImports');
  imports.initializeKeptImports(storage.keptImports);
  await imports.keptImportsReady;
  const { checkpointWindow } = await import('../../src/app/windowCheckpoint');
  const { guardWindowClose } = await import('../../src/shell/keptText');
  const window = new EventTarget();
  const failures = vi.fn();
  guardWindowClose(window, () => checkpointWindow(fields.flushFieldDrafts), failures);
  const draft = { text: '  Latest response\n  ', base: '', rev: 0 };
  fields.registerFieldExit(() => fields.unsavedFields.set('q1:response', draft));
  const key = 'qa:deal';
  imports.keepImport(key, { choices: { mode: 'merge' }, paste: 'Keep the lender’s original words.' });

  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  expect(failures).toHaveBeenCalledOnce();
  refused = false;
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  const restarted = windowStorage(folder);
  expect(restarted.local.read(KEPT_TEXT_KEY)).toMatchObject({ 'edit-field': [['q1:response', draft]] });
  expect(await restarted.keptImports.read(() => {})).toContainEqual({
    key, part: 'choices', value: { mode: 'merge' },
  });
}, processTimeout);

it('refuses a checkpoint when an unreadable import store holds new choices in memory', async () => {
  vi.resetModules();
  const imports = await import('../../src/app/keptImports');
  const { checkpointWindow } = await import('../../src/app/windowCheckpoint');
  const write = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  imports.initializeKeptImports({ read: async () => 'unavailable', write });
  await imports.keptImportsReady;
  expect(checkpointWindow(() => true)).toBe(true);
  imports.keepImport('qa:deal', { choices: { mode: 'append' } });
  expect(checkpointWindow(() => true)).toBe(false);
  expect(checkpointWindow(() => true)).toBe(true);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith([{ key: 'qa:deal', part: 'choices', value: { mode: 'append' } }]);
}, processTimeout);

it('preserves the checkpoint refusal for choices made during a retained read that fails', async () => {
  vi.resetModules();
  const imports = await import('../../src/app/keptImports');
  const { checkpointWindow } = await import('../../src/app/windowCheckpoint');
  const { deferred } = await import('./hostLifecycleHarness');
  const read = deferred<'unavailable'>();
  imports.initializeKeptImports({ read: () => read.promise, write: vi.fn(() => false) });
  imports.keepImport('qa:deal', { choices: { mode: 'append' } });
  read.resolve('unavailable');
  await imports.keptImportsReady;
  expect(checkpointWindow(() => true)).toBe(false);
}, processTimeout);

it('leaves checkpoint policy to the shared acknowledgment callback', async () => {
  vi.resetModules();
  const imports = await import('../../src/app/keptImports');
  const { guardWindowClose } = await import('../../src/shell/keptText');
  const write = vi.fn(() => true);
  imports.initializeKeptImports({ read: async () => [], write });
  await imports.keptImportsReady;
  imports.keepImport('qa:deal', { paste: '  Latest paste\n' });
  const window = new EventTarget();
  const flushFields = vi.fn(() => false);
  guardWindowClose(window, flushFields, vi.fn());
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  expect(flushFields).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
}, processTimeout);
