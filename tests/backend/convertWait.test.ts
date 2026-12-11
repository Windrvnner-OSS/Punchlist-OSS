// @vitest-environment node
// Editing the control file's convertWait changes how long a conversion can take.
import { processDeadlines } from '../setup/processDeadlines';
import { type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import { processTimeout } from '../deadlines';
import { forwardOwnedSpawn } from '../processChild';
import { ownedOfficeTransport } from '../setup/officeTransport';
import { deferred } from '../fixtures/deferred';

const convertWait = vi.hoisted(() => 400);
const fixture = vi.hoisted(() => ({
  started: undefined as ((child: ChildProcess) => void) | undefined,
  script: '',
}));

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const timings = { ...actual.control.timings, convertWait };
  return { ...actual, control: { ...actual.control, timings } };
});

vi.mock('../../src/backend/officeProcess', async (original) => {
  const office = await original<typeof import('../../src/backend/officeProcess')>();
  return {
    ...office,
    async run(file: string, args: string[], timeout: number) {
      const transport = await ownedOfficeTransport();
      return office.run(file, args, timeout, {
        ...transport,
        spawn(_file, _args, options) {
          const child = transport.spawn(process.execPath, ['-e', fixture.script], {
            ...options, stdio: [...(options.stdio as ('ignore' | number)[]), 'ipc'],
          });
          fixture.started?.(child);
          return child;
        },
      });
    },
  };
});

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  // Only the Windows timeout helper still launches through the production default.
  spawn: (...args: Parameters<typeof forwardOwnedSpawn>) => forwardOwnedSpawn(...args),
}));

async function withConverter(script: string, test: (run: Promise<unknown>, child: ChildProcess) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-wait-'));
  // Finish callbacks run in reverse order, so the owner reaps the handles before the folder is removed.
  onTestFinished(() => {
    fixture.started = undefined;
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const doc = path.join(__dirname, 'fixtures', 'Notes.docx');
  const started = deferred<ChildProcess>();
  fixture.started = started.resolve;
  fixture.script = script;
  const convert = libreOfficeConverter({ soffice: 'test-office', profile: path.join(dir, 'profile') });
  const run = convert(doc, dir, 'Notes.pdf').then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await test(run, await started.promise);
}

it('stops and reaps a converter that exceeds timings.convertWait', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await withConverter("process.on('disconnect', () => {}); process.send('ready');", async (run, child) => {
    const exit = once(child, 'exit');
    const [message] = await once(child, 'message');
    expect(message).toBe('ready');
    await vi.advanceTimersByTimeAsync(convertWait - 1);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toMatchObject({
      error: { message: 'LibreOffice did not start', cause: { message: 'it took too long' } },
    });
    await exit;
  });
}, processTimeout);

it('preserves the startup error when stale profile removal fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-error-'));
  const profile = path.join(dir, 'profile');
  const stale = `${profile}-${process.pid}-1`;
  const busy = Object.assign(new Error('EBUSY: stale settings folder is locked'), { code: 'EBUSY' });
  const rm = fs.rmSync;
  const removal = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (target === stale) throw busy;
    return rm(target, options);
  });
  fixture.script = "console.error('javaldx failed: no usable profile'); process.exitCode = 3;";
  try {
    fs.mkdirSync(stale);
    const convert = libreOfficeConverter({ soffice: 'test-office', profile });
    const doc = path.join(__dirname, 'fixtures', 'Notes.docx');
    await expect(convert(doc, dir, 'Notes.pdf')).rejects.toMatchObject({
      message: 'LibreOffice did not start',
      cause: { message: 'exit 3: javaldx failed: no usable profile' },
    });
    expect(removal.mock.calls.some(([target]) => target === stale)).toBe(true);
    expect(fs.existsSync(stale)).toBe(true);
  } finally {
    removal.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);

it('keeps what the converter said on its error stream when it fails', async () => {
  const script = "console.error('javaldx failed: no usable profile'); process.exitCode = 3;";
  await withConverter(script, async (run, child) => {
    const exit = once(child, 'exit');
    expect(await run).toMatchObject({
      error: {
        message: 'LibreOffice did not start', cause: { message: 'exit 3: javaldx failed: no usable profile' },
      },
    });
    expect(await exit).toEqual([3, null]);
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
