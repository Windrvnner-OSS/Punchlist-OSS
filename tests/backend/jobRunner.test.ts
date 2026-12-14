import { control } from '../../src/control';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { askInOrder } from '../../src/backend/askInOrder';
import { currentStopSignal, withHostStop, withStopSignal } from '../../src/backend/signInToken';
import { usageRecorder } from '../../src/backend/usageRecorder';
import { createGate } from '../../src/backend/modelGate';

const parts = Array.from({ length: 2000 }, (_, index) => index);

it.each([1, 4, 8])('admits ordered work separately from model calls at limit %i', async (limit) => {
  const gate = createGate({ max: () => limit });
  const placed: number[] = [];
  const call = async () => {
    const release = await gate.acquire();
    release();
  };
  await askInOrder(parts, async () => Promise.all([call(), call()]), async (part) => {
    await call();
    placed.push(part);
  }, gate);
  expect(placed).toEqual(parts);
});

it('preserves context and bounds jobs at deal scale', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const runner = createJobRunner(createGate({ max: () => 4 }));
  const local = new AsyncLocalStorage<string>();
  let active = 0;
  let peak = 0;
  const stop = new AbortController();
  const totals: number[] = [];
  const usage = usageRecorder({
    clock: () => '2026-01-01T00:00:00.000Z',
    usage: (run) => {
      expect(run.run).toBe('check');
      totals.push(run.calls[0].calls);
    },
  });
  const result = await withStopSignal(stop.signal, () => local.run('usage run', () =>
    usage.logged('check', 'deal', () => runner.map(parts, async (part) => {
      expect(local.getStore()).toBe('usage run');
      expect(currentStopSignal()).toBe(stop.signal);
      peak = Math.max(peak, ++active);
      await setImmediate();
      usage.count('agent', { model: 'standard', prompt: 'check' }, 'reply', { input: 3, output: 1 });
      active--;
      return part;
    }, stop.signal))));
  expect(result).toEqual(parts);
  expect(totals).toEqual([2000]);
  expect(peak).toBe(4);
});

it('rejects nested admission even at one slot', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const runner = createJobRunner(createGate({ max: () => 1 }));
  await expect(runner.map([1], () => runner.map([2], async () => 2))).rejects.toThrow(/inside/i);
});

it('starts four of ten ordered asks without waiting for the first result', async () => {
  const gate = createGate({ max: () => 4 });
  const started: number[] = [];
  const pending = askInOrder(parts.slice(0, 10), async (part) => {
    started.push(part);
    await setImmediate();
    return part;
  }, async () => {}, gate);
  await Promise.resolve();
  const opening = started.slice();
  await pending;
  expect(opening).toEqual([0, 1, 2, 3]);
});

it('cancels waiting jobs and keeps every finished write after stop', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const runner = createJobRunner(createGate({ max: () => 4 }));
  const stop = new AbortController();
  const started: number[] = [];
  const written: number[] = [];
  const jobs = runner.map(parts, async (part) => {
    started.push(part);
    if (part === 0) {
      await setImmediate();
      stop.abort(new Error('Stop draft jobs'));
    }
    await setImmediate();
    written.push(part);
  }, stop.signal);
  await expect(jobs).rejects.toMatchObject({ stopCut: true });
  expect(started).toEqual([0, 1, 2, 3]);
  expect(written.slice().sort()).toEqual(started);
});

it('drains running calls and both admission queues on the host stop', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const { wrapService } = await import('../../src/backend/callLog');
  const { StandInService } = await import('../../src/backend/service');
  const { stopCut } = await import('../../src/backend/stopCut');
  const gate = createGate({ max: () => 4 });
  const runner = createJobRunner(gate);
  const host = new AbortController();
  const saturated = Promise.withResolvers<void>();
  const reached: string[] = [];
  const cleaned: string[] = [];
  const service = wrapService(new StandInService(async ({ prompt }) => {
    reached.push(prompt);
    if (reached.length === 4) saturated.resolve();
    const stop = currentStopSignal();
    if (!stop) return prompt;
    try {
      return await new Promise<never>((_, reject) => {
        stop.addEventListener('abort', () => reject(stopCut(undefined, stop.reason)), { once: true });
      });
    } finally {
      await setImmediate();
      cleaned.push(prompt);
    }
  }), gate);
  const call = (prompt: string) => service.complete({ model: 'standard', prompt });
  const batch = withHostStop(host.signal, () =>
    runner.map(parts, (part) => call(`draft ${part}`), currentStopSignal()));
  await saturated.promise;
  const waiting = ['memo', 'brief', 'ask'].map((name) => withHostStop(host.signal, () => call(name)));
  const drained = Promise.allSettled([batch, ...waiting]);
  host.abort(new Error('The host is closing this Punchlist folder'));

  expect(await drained).toEqual(Array.from({ length: 4 }, () => ({
    status: 'rejected', reason: expect.objectContaining({ stopCut: true }),
  })));
  const started = ['draft 0', 'draft 1', 'draft 2', 'draft 3'];
  expect(reached).toEqual(started);
  expect(cleaned).toEqual(started);
  await expect(runner.map(['new run'], call)).resolves.toEqual(['new run']);
});

it('admits an interactive job ahead of 42 waiting draft jobs', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const runner = createJobRunner(createGate({ max: () => 1 }));
  const order: number[] = [];
  const drafts = runner.map(parts.slice(0, 43), async (part) => {
    order.push(part);
    await setImmediate();
  }, undefined, 0);
  const check = runner.map([-1], async (part) => { order.push(part); });
  await Promise.all([drafts, check]);
  expect(order).toEqual([0, -1, ...parts.slice(1, 43)]);
});

it('lets other jobs use calls between the 18 calls of a long job', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const { wrapService } = await import('../../src/backend/callLog');
  const { StandInService } = await import('../../src/backend/service');
  const gate = createGate({ max: () => 2 });
  const runner = createJobRunner(gate);
  const order: string[] = [];
  const service = wrapService(new StandInService(async ({ prompt }) => {
    order.push(prompt);
    await setImmediate();
    return prompt;
  }), gate);
  await runner.map([18, 2, 2], async (count, job) => {
    for (let part = 0; part < count; part++) {
      await service.complete({ model: 'standard', prompt: `${job}.${part}` });
    }
  });
  expect(order).toHaveLength(22);
  expect(order.indexOf('1.0')).toBeLessThan(order.indexOf('0.17'));
  expect(order.indexOf('2.0')).toBeLessThan(order.indexOf('0.17'));
});

it('stops pulling after a terminal failure and identifies all unstarted parts', async () => {
  const { pullParts } = await import('../../src/backend/workerFanIn');
  const started: number[] = [];
  let failed = false;
  const count = await pullParts(parts, async (part) => {
    started.push(part);
    await setImmediate();
    if (part === 0) failed = true;
  }, () => !failed);
  const limit = control.limits.modelAtOnce;
  expect(started).toEqual(parts.slice(0, limit));
  const lost = parts.slice(count);
  expect(lost).toEqual(parts.slice(limit));
  expect(started.length + lost.length).toBe(2000);
});

it('recovers after 25 clean jobs even when each job uses several model calls', async () => {
  const { createJobRunner } = await import('../../src/backend/jobRunner');
  const { wrapService } = await import('../../src/backend/callLog');
  const { StandInService } = await import('../../src/backend/service');
  let now = 0;
  const gate = createGate({ max: () => 4, now: () => now });
  const runner = createJobRunner(gate);
  const service = wrapService(new StandInService(() => 'reply'), gate);
  const input = { model: 'standard', prompt: 'Review this item' };
  gate.throttled(0);
  now = 60_001;
  await runner.map(parts.slice(0, 25), async () => {});
  expect(gate.limit()).toBe(2);
  await runner.map(parts.slice(0, 24), async () => {
    await service.complete(input);
    await service.complete(input);
  });
  expect(gate.limit()).toBe(2);
  await runner.map([25], () => service.complete(input));
  expect(gate.limit()).toBe(3);
});
