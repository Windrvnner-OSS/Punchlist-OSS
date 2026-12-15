// @vitest-environment node
// #2451: Closing the backend waits for a write in flight to give its lock files up, and a stop admits no new write.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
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
const EDITED: Sheet['grid'] = [['No', 'Question', 'Answer'], ['1', 'Who?', 'Me']];

function held(gate: Promise<void>, reached: () => void): Converter {
  return Object.assign(() => Promise.reject(new Error('no pages')), {
    id: 'stub',
    // the file named out* shows the edited cell
    sheets: async (file: string): Promise<Sheet[]> => {
      const edited = path.basename(file).startsWith('out');
      return [{ name: 'Log', grid: edited ? EDITED : GRID }];
    },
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

it('close waits until a save that is writing has released its owner file', async () => {
  const { backend, gate, request, owner, native } = start();
  gate.resolve();
  const real = fs.readdirSync;
  let closing: Promise<void> | undefined;
  let heldDuringWrite = false;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
    const writing = fs.existsSync(owner) && fs.existsSync(native);
    if (!closing && writing && String(dir) === path.dirname(owner)) {
      heldDuringWrite = true;
      closing = backend.close();
    }
    return (real as (...args: unknown[]) => unknown)(dir, ...rest);
  }) as typeof fs.readdirSync);
  const saved = await backend.qaLogs!.save(request);
  vi.restoreAllMocks();
  expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
  await closing;
  expect(heldDuringWrite).toBe(true);
  expect(fs.existsSync(owner)).toBe(false);
  expect(fs.existsSync(native)).toBe(false);
});

it('a stop admits no new write', async () => {
  const { backend, gate, request, owner } = start();
  gate.resolve();
  backend.stop();
  expect(await backend.qaLogs!.save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
  expect(fs.existsSync(owner)).toBe(false);
  await backend.close();
});
