import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createGate, modelGate } from '../../src/backend/modelGate';
import { nodeSession } from '../../src/backend/session';
import { memoryFolder } from '../adapters/memoryFolder';
import { modelService } from '../../src/backend/model';
import { StandInService, type ModelService } from '../../src/backend/service';
import { tokenHolder, withStopSignal } from '../../src/backend/signInToken';
import { hostModelOptions } from '../../src/host/hostModel';
import { wrapService } from '../../src/backend/callLog';
import { control, type ModelProvider } from '../../src/control';

const methods = {
  complete: true, converse: true, models: false, whoami: false, checkSignIn: false, upload: false,
  list: false, remove: false, release: false, inputLimit: false, outputLimit: false, inlineTextBytes: false,
  prepareWorkbook: false, ready: false, modelId: false, compaction: false,
} satisfies Record<keyof ModelService, boolean>;

const input = { model: 'standard', prompt: 'Read this item' };
const providers: ModelProvider[] = ['claude', 'openai', 'north', 'azure', 'gateway', 'chatgpt', 'bedrock', 'vertex'];

describe('the shared model call gate', () => {
  it.each(providers)('queues %s model methods behind the process gate', async (provider) => {
    const stop = new AbortController();
    const held = await Promise.all(Array.from({ length: control.limits.modelAtOnce }, () => modelGate.acquire()));
    const fetch = async () => {
      throw new Error('the queued request reached the connector');
    };
    try {
      const service = modelService({ service: provider, token: tokenHolder({ token: 'test' }), fetch }).service;
      const calls = Object.entries(methods).flatMap(([name, runsModel]) => {
        if (!runsModel) return [];
        return [withStopSignal(stop.signal, async () => {
          if (name === 'complete') return service.complete(input);
          return service.converse?.(input);
        })];
      });
      const outcomes = Promise.allSettled(calls);
      await setImmediate();
      stop.abort(new Error('stop waiting'));
      expect(await outcomes).toEqual(calls.map(() => ({
        status: 'rejected', reason: expect.objectContaining({ stopCut: true }),
      })));
    } finally {
      for (const release of held) release();
    }
  });

  it('leaves signed-out identity and lists accessible while model calls wait', async () => {
    const holder = tokenHolder({ waitMs: 0 });
    const options = hostModelOptions(holder);
    const held = await Promise.all(Array.from({ length: control.limits.modelAtOnce }, () => modelGate.acquire()));
    const stop = new AbortController();
    try {
      const pending = withStopSignal(stop.signal, () => options.service.complete(input));
      const outcome = Promise.allSettled([pending]);
      expect(options.signedInNow()).toBe(false);
      const folder = memoryFolder();
      const local = { ...folder, write: (key: string, value: string) => { folder.files.set(key, value); } };
      const session = nodeSession({ ...options, local, signedIn: () => 'Local User' });
      await expect(session.load()).resolves.toMatchObject({ ok: true, value: { models: [], defaultModel: '' } });
      await expect(options.service.whoami()).resolves.toEqual({ name: '' });
      await expect(options.service.models()).resolves.toHaveProperty('default', 'standard');
      stop.abort(new Error('stop waiting'));
      expect(await outcome).toEqual([{ status: 'rejected', reason: expect.objectContaining({ stopCut: true }) }]);
    } finally {
      for (const release of held) release();
    }
  });

  it('shares a limit across 2,000 calls and cuts, recovers and cancels waiting calls', async () => {
    let now = 0;
    let active = 0;
    let peak = 0;
    let peakAfterBusy = 0;
    const limits: number[] = [];
    const gate = createGate({ max: () => 4, now: () => now });
    gate.onLimitChange((limit) => limits.push(limit));
    const service = wrapService(new StandInService(async ({ prompt }) => {
      active++;
      peak = Math.max(active, peak);
      if (prompt === '0') gate.throttled(0);
      if (Number(prompt) >= 4) peakAfterBusy = Math.max(peakAfterBusy, active);
      await setImmediate();
      active--;
      return prompt;
    }), gate);
    const calls = Array.from({ length: 2000 }, (_, index) => index % 3 === 0
      ? service.converse!({ ...input, prompt: String(index) })
      : service.complete({ ...input, prompt: String(index) }));
    await Promise.all(calls);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peakAfterBusy).toBe(2);
    expect(limits).toEqual([2]);
    now = 60_001;
    for (let index = 0; index < 25; index++) gate.beginRun()();
    expect(limits).toEqual([2, 3]);
    const held = await Promise.all(Array.from({ length: 3 }, () => gate.acquire()));
    const stop = new AbortController();
    const outcomes = Promise.allSettled(Array.from({ length: 2000 }, () =>
      withStopSignal(stop.signal, () => service.complete(input))));
    stop.abort(new Error('stop waiting'));
    expect((await outcomes).every((outcome) => outcome.status === 'rejected' && outcome.reason.stopCut)).toBe(true);
    for (const release of held) release();
  });

  it('lets an interactive call start before 42 queued drafts', async () => {
    const gate = createGate({ max: () => 1 });
    const hold = await gate.acquire();
    const order: string[] = [];
    const service = wrapService(new StandInService(({ prompt }) => {
      order.push(prompt);
      return prompt;
    }), gate);
    const drafts = Array.from({ length: 42 }, () => service.complete({ ...input, prompt: 'draft' }));
    const chat = service.converse!({ ...input, prompt: 'chat' });
    hold();
    await Promise.all([...drafts, chat]);
    expect(order).toEqual(['chat', ...Array<string>(42).fill('draft')]);
  });
});

it('uses the same process gate for backend jobs and host connector permits', async () => {
  const { vi } = await import('vitest');
  const { setup } = await import('./reviewKit');
  const { hostService } = await import('../../src/host/hostModel');
  const service = hostService(tokenHolder({ token: 'test' }), undefined, false);
  const acquire = vi.spyOn(modelGate, 'acquire');
  const begin = vi.spyOn(modelGate, 'beginRun');
  try {
    const { ai } = setup(() => ({}), {});
    await ai.jobs.map([input], (request) => service.complete(request));
    expect(acquire.mock.contexts).toEqual([modelGate]);
    expect(begin.mock.contexts).toEqual([modelGate]);
  } finally {
    acquire.mockRestore();
    begin.mockRestore();
  }
});
