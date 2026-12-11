// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { StandInService, newDeal, pcApp, pdf, put, tmp, until, untilIndexed, type PcApp } from './kit';



afterEach(() => vi.useRealTimers());

it('times out when progress stalls', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const waiting = until('a stalled step', () => false, 200, () => 1).catch((error) => {
    expect(Date.now() - start).toBe(200);
    throw error;
  });
  await Promise.all([
    expect(waiting).rejects.toThrow('timed out waiting for: a stalled step'),
    vi.advanceTimersByTimeAsync(200),
  ]);
});

it('waits beyond the stall window while progress advances', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  let progress = 0;
  const waiting = until('an advancing step', () => Date.now() - start >= 600, 200, () => progress++);
  await Promise.all([expect(waiting).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(600)]);
});

it('uses a fixed deadline when there is no progress callback', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const waiting = until('a fixed step', () => Date.now() - start >= 250, 200);
  await Promise.all([
    expect(waiting).rejects.toThrow('timed out waiting for: a fixed step'),
    vi.advanceTimersByTimeAsync(200),
  ]);
});

/** a PC whose indexing progress answers from a script, one answer per look; the last answer repeats */
const pcAnswering = (answers: unknown[]) => ({
  backend: { docs: { poll: async () => (answers.length > 1 ? answers.shift() : answers[0]) } },
}) as unknown as PcApp;

const running = { ok: true, value: { done: false } };
const finished = { ok: true, value: { done: true } };
const stopped = (why?: string) => ({ ok: true, value: { done: false, stopped: true, why } });

it('waits for indexing until the deal reports done', async () => {
  const pc = pcAnswering([running, running, finished]);
  await expect(untilIndexed(pc, 'deal', 5000)).resolves.toBeUndefined();
});

it('fails with the reason when the indexing run stays stopped', async () => {
  const pc = pcAnswering([stopped('The data room stopped answering.')]);
  const failure = 'the indexing run stopped: The data room stopped answering.';
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow(failure);
});

it('names a missing reason when the indexing run stopped without one', async () => {
  const pc = pcAnswering([stopped()]);
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow('the indexing run stopped: no reason given');
});

it('does not fail on one look that shows a stop before the run is seen again', async () => {
  const pc = pcAnswering([stopped(), running, finished]);
  await expect(untilIndexed(pc, 'deal', 5000)).resolves.toBeUndefined();
});

it('fails within seconds, not the window, when a real indexing run loses the data room', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 0; i < 8; i++) put(vdr, `f${i}.pdf`, pdf(`doc ${i}`));
  const pc = await pcApp(root, 'Office', { service: new StandInService(() => '', '') });
  const realStream = fs.createReadStream;
  let opened = 0;
  // The data room answers for three files, then every read fails, as a network share that drops does.
  (fs as any).createReadStream = (file: any, ...rest: any[]) => {
    if (typeof file !== 'string' || !file.startsWith(vdr) || ++opened <= 3) return (realStream as any)(file, ...rest);
    const pass = new PassThrough();
    setTimeout(() => pass.destroy(Object.assign(new Error('EIO'), { code: 'EIO' })), 5);
    return pass;
  };
  const start = Date.now();
  try {
    const indexing = newDeal(pc, 'Dropped', vdr, 120_000);
    await expect(indexing).rejects.toThrow('the indexing run stopped: The data room stopped answering.');
    expect(Date.now() - start).toBeLessThan(30_000);
  } finally {
    (fs as any).createReadStream = realStream;
    await pc.backend.close();
  }
}, processTimeout);

it('fails with the error when the indexing progress cannot be read', async () => {
  const pc = pcAnswering([{ ok: false, error: { kind: 'failed', message: 'index gone' } }]);
  const failed = (await untilIndexed(pc, 'deal', 5000).catch((error: unknown) => error)) as Error;
  expect(failed.message).toBe('Indexing progress could not be read');
  expect(String((failed.cause as Error).message)).toContain('index gone');
});

it('names the wait it was given when it times out', async () => {
  const pc = pcAnswering([running]);
  await expect(untilIndexed(pc, 'deal', 200, 'the office to index')).rejects.toThrow('the office to index');
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
