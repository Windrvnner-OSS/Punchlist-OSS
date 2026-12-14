// @vitest-environment node
// #2009: only a caller's disconnect and `stop host` stop work. A folder switch lets the requests in flight and the
// work the old folder already started (a draft's model call) finish, as the folder keeper's change wait expects, and
// `stop host` still ends them, also on a folder whose backend is still opening.
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { waitForStep } from '../deadlines';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/app/action';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { RequestDraft } from '../../src/app/commands/drafts';
import { HOST_STOPPING, type Backend } from '../../src/backend/compose';
import { currentStopSignal, tokenHolder } from '../../src/backend/signInToken';
import { StandInService } from '../../src/backend/service';
import { ok, resultValue } from '../../src/domain/result';
import { savedFolder } from '../../src/host/folderKeeper';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { standInConverter } from '../backend/docsKit';
import { deferred, fixture, processTimeout } from './hostLifecycleHarness';

/** A wait that ends with its gate, or with the stop it runs under; says which stops it saw. */
function heldWork() {
  const gate = deferred<void>();
  const started = deferred<void>();
  const seen = { started: false, stopped: false };
  const run = async () => {
    seen.started = true;
    started.resolve();
    const stop = currentStopSignal();
    await new Promise<void>((done, refuse) => {
      const end = () => {
        seen.stopped = true;
        refuse(Object.assign(new Error(String(stop?.reason?.message)), { code: 'unreachable' }));
      };
      if (stop?.aborted) end();
      stop?.addEventListener('abort', end, { once: true });
      void gate.promise.then(() => done());
    });
  };
  return { gate, started: started.promise, seen, run };
}

function waitingAction(work: ReturnType<typeof heldWork>) {
  return defineAction({
    name: 'Waiting', description: 'waits on a held model call', confirms: false, input: z.object({}),
    stoppable: true,
    run: async () => {
      await work.run();
      return ok('finished');
    },
  });
}

async function hostWithDraft() {
  const setup = fixture();
  const other = path.join(setup.home, 'other folder');
  mkdirSync(other);
  const draft = heldWork();
  const service = new StandInService(async () => {
    await draft.run();
    return 'The conditions are listed in schedule 3.';
  }, 'Test user');
  const base = setup.backendOptions.getMockImplementation()!;
  const { convert } = standInConverter();
  setup.backendOptions.mockImplementation((sharedPath: string) => ({ ...base(sharedPath), service, convert }));
  const backends: Backend[] = [];
  const opening = { hold: undefined as Promise<void> | undefined };
  const secondOpened = deferred<void>();
  const storeServices = (backend: Backend) => {
    backends.push(backend);
    if (backends.length === 2) secondOpened.resolve();
    const services = hostServices(backend);
    const boot = backend.repo.list.bind(backend.repo);
    // a test may hold the opening of a later folder's Store while the host stops
    backend.repo.list = async (...args) => {
      if (backends.indexOf(backend) > 0) await opening.hold;
      return boot(...args);
    };
    return services;
  };
  const holder = tokenHolder({ waitMs: 0 });
  const host = resultValue(await startHost({ ...setup, holder, storeServices }));
  const vdr = path.join(setup.home, 'vdr');
  mkdirSync(vdr);
  writeFileSync(path.join(vdr, 'Credit Agreement.doc'), 'conditions precedent');
  const { localPath } = setup.install.places();
  return { host, localPath, other, draft, backends, opening, secondOpened: secondOpened.promise, vdr };
}

async function heldDraft({ host, draft, vdr }: Awaited<ReturnType<typeof hostWithDraft>>) {
  const store = host.active()!.store;
  const folder = { path: vdr, label: 'Data room', files: 1, size: '1 KB' };
  resultValue(await store.dispatch(CreateDeal, { name: 'Proseware', folders: [folder], indexHere: true }));
  const dealId = Object.values(store.get().deals)[0].id;
  await vi.waitFor(() => expect(store.get().deals[dealId].stage).toBe('ready'), { timeout: 20_000 });
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const questionId = Object.keys(store.get().questions)[0];
  resultValue(await store.dispatch(RequestDraft, { dealId, questionId }));
  // The draft starts after the deal and index are saved to disk.
  await waitForStep(draft.started, 'the held draft to start', 25_000);
  return { store, questionId };
}

it('a folder switch lets a request in flight and a started draft finish, unstopped', async () => {
  const made = await hostWithDraft();
  const { host, localPath, other, draft } = made;
  const { store, questionId } = await heldDraft(made);
  const request = heldWork();
  const caller = new AbortController();
  const waiting = host.accept((runtime) => waitingAction(request).run(runtime.store, {}, 'hosted'), caller.signal);
  await waitForStep(request.started, 'the live request to start', 25_000);
  const switching = host.changeFolder(other);
  await new Promise((done) => setTimeout(done, 50));
  expect(request.seen.stopped).toBe(false);
  expect(draft.seen.stopped).toBe(false);
  request.gate.resolve();
  draft.gate.resolve();
  expect(await waiting).toEqual(ok('finished'));
  expectOk(await switching);
  expect(savedFolder(localPath)).toBe(other);
  // the stand-in's reply is not the search's JSON, so the draft ends failed on that, never on a stop
  expect(store.get().questions[questionId].draft?.status).not.toBe('pending');
  expect(store.get().questions[questionId].draft?.error).not.toContain(HOST_STOPPING);
  await host.close();
}, processTimeout);

it('stop host still ends a request in flight and a started draft', async () => {
  const made = await hostWithDraft();
  const { host, draft } = made;
  await heldDraft(made);
  const request = heldWork();
  const waiting = host.accept((runtime) => waitingAction(request).run(runtime.store, {}, 'hosted'),
    new AbortController().signal);
  await waitForStep(request.started, 'the stoppable request to start', 25_000);
  await host.close();
  expect(await waiting).toMatchObject({ ok: false, error: { message: HOST_STOPPING } });
  expect(draft.seen.stopped).toBe(true);
}, processTimeout);

it('stop host stops the backend of a folder still opening in a switch', async () => {
  const { host, other, backends, opening, secondOpened } = await hostWithDraft();
  const hold = deferred<void>();
  opening.hold = hold.promise;
  const switching = host.changeFolder(other);
  await waitForStep(secondOpened, 'the replacement backend to open');
  host.stop();
  expect(backends[1].stopping.aborted).toBe(true);
  hold.resolve();
  await switching;
  await host.close();
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
