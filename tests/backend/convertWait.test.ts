// @vitest-environment node
// Editing the control file's convertWait changes how long a conversion can take.
import { processDeadlines } from '../setup/processDeadlines';
import { type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import { processTimeout } from '../deadlines';
import { reapAtTestEnd } from '../processChild';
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

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(file: string, args: string[], options: SpawnOptions) {
      if (!args.some((arg) => arg.startsWith('-env:UserInstallation='))) {
        const child = actual.spawn(file, args, options);
        reapAtTestEnd(child, 'the converter taskkill helper');
        return child;
      }
      const child = actual.spawn(process.execPath, ['-e', fixture.script], {
        ...options, stdio: [...(options.stdio as ('ignore' | number)[]), 'ipc'],
      });
      reapAtTestEnd(child, 'the substituted converter launcher');
      fixture.started?.(child);
      return child;
    },
  };
});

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
