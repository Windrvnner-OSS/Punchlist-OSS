import { waitedTestTimeout, waitForStep } from '../deadlines';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { FOLDER_CHECK, freshenOutcome } from '../../src/app/folderWatch';
import { Store } from '../../src/app/store';
import { startUnattended } from '../../src/app/unattended';
import { composeBackend } from '../../src/backend/compose';
import type { nodeAi } from '../../src/backend/ai';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { fail, ok, resultValue } from '../../src/domain/result';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import type { DocumentService } from '../../src/ports';
import { pdf } from '../backend/docsKit';
import { base, fakeTime, fixture, gate, processTimeout, seed } from './hostLifecycleHarness';

async function seedIndexing(options: ReturnType<typeof fixture>, room: string, unknown: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  const local = hostPreferences(nodeFolder(options.install.preferencesPath), () => undefined);
  const store = new Store({ ...hostServices(backend), local });
  try {
    await store.boot();
    const make = async (name: string, folder: string) => {
      const folders = [{ label: name, path: folder, files: 1, size: '1 kB', indexed: 0, reviewed: 0 }];
      resultValue(await store.dispatch(store.commandNamed('CreateDeal')!, { name, folders }));
      const deal = Object.values(store.get().deals).find((row) => row.folders[0].path === folder)!;
      return deal;
    };
    const known = await make('Known room', room);
    const newDeal = await make('Unknown room', unknown);
    resultValue(await backend.docs.index(known.id, known.folders));
    await backend.drain();
    expect(store.get().deals[known.id].stage).toBe('indexing');
    return { known, newDeal };
  } finally {
    await store.quiesce();
    store.closing();
    store.dispose();
    await backend.close();
  }
}

test('unattached host finishes indexing and discovers moved and new documents', async () => {
  const options = fixture();
  const room = path.join(options.home, 'original');
  const moved = path.join(options.home, 'moved');
  const unknown = path.join(options.home, 'unknown');
  mkdirSync(room);
  mkdirSync(unknown);
  writeFileSync(path.join(room, 'Credit agreement.pdf'), pdf('The executed credit agreement.'));
  writeFileSync(path.join(unknown, 'Untouched.pdf'), pdf('An unapproved data room.'));
  const { known, newDeal } = await seedIndexing(options, room, unknown);
  renameSync(room, moved);
  const local = options.install.places().localPath;
  writeFileSync(path.join(local, 'folder-rules.json'), JSON.stringify([{ from: room, to: moved }]));
  let host: RunningHost | undefined;
  const time = fakeTime(base);
  const firstPass = vi.fn<(dealId: string) => void>();
  const lookup = gate<void>();
  const lookupStarted = gate<void>();
  const keyInformation = vi.fn(async (_dealId: string) => {
    lookupStarted.resolve();
    await lookup.promise;
    return fail({ kind: 'failed', message: 'Lookup test failure' });
  });
  const sideLetter = path.join(moved, 'Side letter.pdf');
  const looked = gate<void>();
  try {
    host = resultValue(await startHost({
      ...options,
      storeServices(backend) {
        const ai = backend.ai as ReturnType<typeof nodeAi>;
        const pass = ai.firstPass.bind(ai);
        ai.firstPass = (dealId) => {
          firstPass(dealId);
          return pass(dealId);
        };
        const services = hostServices(backend);
        services.ai.keyInformation = keyInformation;
        const freshen = services.docs.freshen!.bind(services.docs);
        // the folder check has looked at the new file and started indexing it
        services.docs.freshen = async (...args) => {
          const outcome = await freshen(...args);
          if (existsSync(sideLetter)) looked.resolve();
          return outcome;
        };
        return services;
      }, time,
      backendOptions: (folder) => ({ ...options.backendOptions(folder), settleMs: 0 }),
    }));
    const runtime = host.active()!;
    // No event covers the Store, stall list and folders file together.
    // The waits allow 40 + 10 + 10 + 40 = 100 s, leaving 20 s of the 120 s test for other work.
    await vi.waitFor(() => {
      expect(runtime.store.get().deals[known.id].stage).toBe('ready');
      expect(runtime.store.get().activity.indexStalled).toContain(newDeal.id);
      expect(readFileSync(path.join(local, 'folders.json'), 'utf8')).toContain(JSON.stringify(moved));
    }, { timeout: 40_000, message: 'Waiting for initial indexing and folder discovery' });
    await waitForStep(lookupStarted.promise, 'key information lookup to start', 10_000);
    expect(keyInformation).toHaveBeenCalledExactlyOnceWith(known.id);
    expect(runtime.store.get().deals[known.id].keyInfoAt).toBe('');
    const recorded = resultValue(await runtime.backend.repo.get('deal', known.id));
    expect(recorded?.envelope.data).toMatchObject({ folders: [{ indexed: 1, path: room }] });
    expect(resultValue(await runtime.backend.docs.poll(newDeal.id))).toMatchObject({ folders: [] });
    // the first pass waits for the lookup to end, so let the lookup fail before the next indexing is awaited
    lookup.resolve();
    writeFileSync(sideLetter, pdf('A newly filed side letter.'));
    time.advance(FOLDER_CHECK.every);
    await waitForStep(looked.promise, 'the folder check to discover the side letter', 10_000);
    // the first pass and the lookup wait for the folder look to record the new counts, so advance time first;
    // the fake clock has to be advanced by this loop, so no event can replace it
    await vi.waitFor(async () => {
      time.advance(FOLDER_CHECK.poll);
      const row = resultValue(await runtime.backend.repo.get('deal', known.id));
      expect(row?.envelope.data).toMatchObject({ folders: [{ indexed: 2, path: room }] });
    }, { timeout: 40_000, message: 'Waiting for the side letter index count to be saved' });
    expect(resultValue(await runtime.backend.docs.list!(known.id)).map((doc) => doc.name).sort())
      .toEqual(['Credit agreement.pdf', 'Side letter.pdf']);
    await runtime.backend.drain();
    expect(firstPass).toHaveBeenCalledExactlyOnceWith(known.id);
    expect(runtime.store.get().deals[known.id].keyInfoAt).toBe('');
  } finally {
    lookup.resolve();
    await host?.close();
  }
}, waitedTestTimeout);

test('unattended registration waits for a successful boot retry and starts once', async () => {
  const options = fixture();
  const backend = composeBackend(options.backendOptions(options.folder));
  const local = hostPreferences(nodeFolder(options.install.preferencesPath), () => undefined);
  const findFolders = vi.spyOn(backend.docs, 'findFolders');
  const list = vi.spyOn(backend.repo, 'list');
  list.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Fixture deal read refused' }));
  const store = new Store({ ...hostServices(backend), local });
  const stop = startUnattended(store);
  try {
    await store.boot();
    expect(store.get().boot.stage).not.toBe('ready');
    expect(findFolders).not.toHaveBeenCalled();
    await store.retryBoot();
    expect(store.get().boot.stage).toBe('ready');
    expect(findFolders).toHaveBeenCalledOnce();
    await store.retryBoot();
    expect(findFolders).toHaveBeenCalledOnce();
  } finally {
    stop();
    stop();
    await store.quiesce();
    store.closing();
    store.dispose();
    await backend.close();
  }
}, processTimeout);

test('retirement wakes a folder watcher without starting another poll', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const waiting = gate<void>();
  const polled = { folders: [], log: [], done: false };
  const poll = vi.fn<DocumentService['poll']>()
    .mockResolvedValueOnce(ok(polled))
    .mockResolvedValue(ok({ ...polled, done: true }));
  const host = resultValue(await startHost({
    ...options,
    storeServices: (backend) => ({
      ...hostServices(backend), docs: { ...backend.docs, freshen: async () => ok('same'), poll },
    }),
  }));
  const { store } = host.active()!;
  const wait = store.wait.bind(store);
  vi.spyOn(store, 'wait').mockImplementation((ms, register) => {
    const pending = wait(ms, register);
    if (ms === FOLDER_CHECK.poll) waiting.resolve();
    return pending;
  });
  try {
    const watching = freshenOutcome(store, dealId);
    await waitForStep(Promise.race([waiting.promise, watching.then((outcome) => {
      throw new Error(`Watcher ended before waiting: ${JSON.stringify(outcome)}`);
    })]), 'the folder watcher to begin waiting');
    await host.close();
    expect(poll).toHaveBeenCalledExactlyOnceWith(dealId);
    expect(await watching).toBe('notLooked');
  } finally {
    await host.close();
  }
}, processTimeout);
