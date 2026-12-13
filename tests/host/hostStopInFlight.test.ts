// @vitest-environment node
// #2009: `stop host` completes while long work is in flight: an index run over many files, a draft whose model call
// never answers, and a stoppable request waiting on its own model call. The host's stop fires before the runtime
// waits for its work, so each ends: the run at a file boundary (the files it read stay indexed), the draft as ended,
// the request with the stop's reason.
import { processDeadlines } from '../setup/processDeadlines';
import { waitForStep } from '../deadlines';
import { stopCut } from '../../src/backend/stopCut';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/app/action';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { RequestDraft } from '../../src/app/commands/drafts';
import { DRAFT_ENDED } from '../../src/app/draftEnded';
import { HOST_STOPPING } from '../../src/backend/compose';
import { currentStopSignal, tokenHolder } from '../../src/backend/signInToken';
import { StandInService } from '../../src/backend/service';
import type { Converter } from '../../src/backend/convert';
import { ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { standInConverter } from '../backend/docsKit';
import { deferred, fixture, processTimeout } from './hostLifecycleHarness';

const FILES = 150;
const HELD_AT = 40;

/** Ends when the stop it runs under aborts, as a held call on a real connector does. */
function untilStop(): Promise<never> {
  const stop = currentStopSignal();
  return new Promise((_, refuse) => {
    const end = () => refuse(stopCut(undefined, stop?.reason));
    if (stop?.aborted) end();
    stop?.addEventListener('abort', end, { once: true });
  });
}

/** The stand-in converter, held on its `HELD_AT`th file until the test lets it go. */
function heldConverter() {
  const { calls, convert } = standInConverter();
  const reached = deferred<void>();
  const gate = { reached: reached.promise, release: () => {} };
  const held = Object.assign(async (...args: Parameters<Converter>) => {
    if (calls.length + 1 === HELD_AT) {
      reached.resolve();
      await new Promise<void>((done) => { gate.release = done; });
    }
    return convert(...args);
  }, { id: convert.id, sheets: convert.sheets }) as Converter;
  return { calls, convert: held, gate };
}

const Waiting = defineAction({
  name: 'Waiting', description: 'waits on a model call that never answers', confirms: false, input: z.object({}),
  stoppable: true,
  run: async () => {
    await untilStop();
    return ok(undefined);
  },
});

it('stop host completes with an index run, a draft and a stoppable request in flight', async () => {
  const setup = fixture();
  const vdr = path.join(setup.home, 'vdr');
  fs.mkdirSync(vdr);
  for (let i = 1; i <= FILES; i++) {
    fs.writeFileSync(path.join(vdr, `Doc ${String(i).padStart(3, '0')}.doc`), `text ${i}`);
  }
  const held = heldConverter();
  const drafted = deferred<void>();
  const service = new StandInService(() => {
    drafted.resolve();
    return untilStop();
  }, 'Test user');
  const base = setup.backendOptions.getMockImplementation()!;
  const options = (sharedPath: string) => ({ ...base(sharedPath), service, convert: held.convert });
  setup.backendOptions.mockImplementation(options);
  const holder = tokenHolder({ waitMs: 0 });
  const host = resultValue(await startHost({ ...setup, holder, storeServices: hostServices }));
  const store = host.active()!.store;
  const folder = { path: vdr, label: 'Data room', files: FILES, size: '1 MB' };
  resultValue(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [folder], indexHere: true }));
  const dealId = Object.values(store.get().deals)[0].id;
  await waitForStep(held.gate.reached, 'the index run to reach the converter', 25_000);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const questionId = Object.keys(store.get().questions)[0];
  resultValue(await store.dispatch(RequestDraft, { dealId, questionId }));
  await waitForStep(drafted.promise, 'the draft to start', 25_000);
  const caller = new AbortController();
  const waiting = host.accept((runtime) => Waiting.run(runtime.store, {}, 'hosted'), caller.signal);
  const closing = host.close();
  held.gate.release();
  await closing;
  expect((await waiting).ok).toBe(false);
  expect(held.calls).toHaveLength(HELD_AT);
  expect(store.get().questions[questionId].draft).toMatchObject({
    status: 'failed', error: `${DRAFT_ENDED}: ${HOST_STOPPING}`,
  });
}, processTimeout);

it('the host stop ends a waiting request and the runtime work before the host waits for its replies', async () => {
  const setup = fixture();
  const holder = tokenHolder({ waitMs: 0 });
  const host = resultValue(await startHost({ ...setup, holder, storeServices: hostServices }));
  const runtime = host.active()!;
  const waiting = host.accept((active) => Waiting.run(active.store, {}, 'hosted'), new AbortController().signal);
  // `stop host` waits for the replies in flight before it closes the host (src/host/main.ts), so the stop comes first
  host.stop();
  // the request ends with the host's own reason, not a bare abort
  expect(await waiting).toMatchObject({ ok: false, error: { message: HOST_STOPPING } });
  expect(runtime.backend.stopping.aborted).toBe(true);
  await host.close();
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
