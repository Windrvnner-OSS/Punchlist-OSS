// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { processTimeout } from '../deadlines';
import { deferred } from '../fixtures/deferred';
import { pcApp, StandInService, tmp } from './kit';

it('retries the same model request only after its scheduled wait is released', async () => {
  const root = tmp();
  const waiting = deferred<number>();
  const release = deferred<void>();
  const delays: number[] = [];
  const message = 'What governing law applies to the proposed facility?';
  const text = 'No facility agreement has been provided.';
  const service = new StandInService(() => {
    if (service.calls.length === 1) throw Object.assign(new Error('Temporary model failure'), { status: 503 });
    return JSON.stringify({ text, sources: [] });
  });
  const pc = await pcApp(root, 'Office', {
    service,
    retrySleep: (delay) => {
      delays.push(delay);
      waiting.resolve(delay);
      return release.promise;
    },
  });
  const run = pc.backend.ai.answer({ message, history: [], model: 'standard' });
  try {
    const first = await Promise.race([waiting.promise, run]);
    expect(first).toBe(control.timings.aiRetryWait);
    expect(service.calls).toHaveLength(1);
    const [request] = service.calls;
    expect(request).toMatchObject({ model: 'standard', prompt: expect.stringContaining(message) });
    release.resolve();
    expect(await run).toMatchObject({ ok: true, value: { text, sources: [] } });
    expect(service.calls).toEqual([request, request]);
    expect(delays).toEqual([control.timings.aiRetryWait]);
  } finally {
    release.resolve();
    await run;
    await pc.backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
