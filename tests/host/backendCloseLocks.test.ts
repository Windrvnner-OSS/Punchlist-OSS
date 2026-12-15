// @vitest-environment node
// #2451: Closing the backend waits for a save in flight to give its owner file up, and a stop admits no new save.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import type { Converter } from '../../src/backend/convert';
import { sha256 } from '../../src/backend/qaLogFolder';
import type { Sheet } from '../../src/domain/sheets';
import { deferred, fixture } from './hostLifecycleHarness';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

const GRID: Sheet['grid'] = [['No', 'Question', 'Answer'], ['1', 'Who?', '']];

function held(gate: Promise<void>, reached: () => void): Converter {
  return Object.assign(() => Promise.reject(new Error('no pages')), {
    id: 'stub',
    sheets: async (): Promise<Sheet[]> => [{ name: 'Log', grid: GRID }],
    async edit() {
      reached();
      await gate;
      return new Uint8Array(Buffer.from('edited'));
    },
  }) as unknown as Converter;
}

function start() {
  const options = fixture();
  cleanups.push(options.clean);
  const log = fs.mkdtempSync(path.join(os.tmpdir(), 'close-locks-'));
  cleanups.push(() => fs.rmSync(log, { recursive: true, force: true }));
  fs.writeFileSync(path.join(log, 'Log.xlsx'), 'original');
  const gate = deferred<void>();
  const reached = deferred<void>();
  const convert = held(gate.promise, reached.resolve);
  const backend = composeBackend({ ...options.backendOptions(options.folder), convert });
  const steps = [{ kind: 'cell' as const, row: 1, col: 2, value: 'Me' }];
  const request = { folder: log, file: 'Log.xlsx', sheet: 'Log', steps, stamp: sha256(Buffer.from('original')) };
  const owner = path.join(log, '~$Log.xlsx');
  return { backend, gate, reached, request, owner, native: path.join(log, '.~lock.Log.xlsx#') };
}

it('close waits until a save in flight has released its owner file', async () => {
  const { backend, gate, reached, request, owner, native } = start();
  const saving = backend.qaLogs!.save(request);
  await reached.promise;
  expect(fs.existsSync(owner)).toBe(true);
  expect(fs.existsSync(native)).toBe(true);
  let closed = false;
  const closing = backend.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(closed).toBe(false);
  gate.resolve();
  await saving;
  await closing;
  expect(fs.existsSync(owner)).toBe(false);
});

it('a stop admits no new save', async () => {
  const { backend, request, owner } = start();
  backend.stop();
  expect(await backend.qaLogs!.save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
  expect(fs.existsSync(owner)).toBe(false);
  await backend.close();
});
