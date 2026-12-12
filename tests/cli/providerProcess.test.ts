// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { processRunning } from '../../src/backend/processIdentity';
import { processTimeout } from '../deadlines';
import { runProviderChild } from './providerProcess';

it('reports an aborted provider command only after the child has closed', async () => {
  const script = `
    process.on('SIGINT', () => process.exit(0));
    process.send(process.pid);
    setInterval(() => {}, 1000);
  `;
  const controller = new AbortController();
  const error = new DOMException('Provider command cancelled', 'AbortError');
  let received!: (pid: unknown) => void;
  const ready = new Promise<unknown>((resolve) => { received = resolve; });
  const result = runProviderChild({
    name: 'the cancellable provider CLI', file: process.execPath, args: ['-e', script],
    options: { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }, onMessage: received,
  }, '', controller.signal);
  let settled = false;
  const outcome = result.then(
    () => { settled = true; return undefined; },
    (failure: unknown) => { settled = true; return failure; },
  );
  const pid = await Promise.race([ready, result]);
  expect(typeof pid).toBe('number');
  controller.abort(error);
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(await outcome).toBe(error);
  expect(processRunning(pid as number)).toBe(false);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
