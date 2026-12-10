// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { noted } from '../../src/ports/errorNotes';
import { processTimeout } from '../deadlines';
import { captureProviderCli } from './providerProcess';

it('reports an aborted provider command only after the child has closed', async () => {
  const script = "process.once('message', () => process.exit(0)); process.send('ready');";
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  let settled = false;
  const result = captureProviderCli(child);
  const watched = result.then(() => { settled = true; }, (error) => {
    noted(error, 'observing a cancelled provider process');
    settled = true;
  });
  try {
    const [marker] = await once(child, 'message');
    expect(marker).toBe('ready');
    const error = new DOMException('Provider command cancelled', 'AbortError');
    child.emit('error', error);
    await Promise.resolve();
    expect(settled).toBe(false);
    child.send('exit');
    await expect(result).rejects.toBe(error);
    expect(child.exitCode).toBe(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await watched;
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
