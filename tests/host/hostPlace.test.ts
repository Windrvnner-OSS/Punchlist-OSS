// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { waitForStep } from '../deadlines';
import { hostEventLog, reportFolderSwitch } from '../../src/host/hostLog';
import { hostFolderRequests, hostPlace, type FolderReply } from '../../src/host/hostPlace';
import { fail, ok, rejected, resultValue } from '../../src/domain/result';
import type { RunningHost } from '../../src/host/lifecycle';
import { resolveInstall } from '../../src/host/install';
import { SHARED_FOLDER } from '../../src/host/platform';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';
import { gate } from '../fixtures/gate';

function teamFolder(root: string, name: string) {
  const folder = path.join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'changes-fixture-_-0001.jsonl'), '');
  return folder;
}

test('the host reports its folder and the Punchlist folders found in OneDrive', async () => {
  let suggested: string;
  await withCatalogHost(async (host, { folder }) => {
    const place = host.active()?.store.services.place;
    expect(place).toBeDefined();
    expect(await place!.get()).toEqual(ok({ path: folder, found: [suggested], suggested }));
  }, async (options) => {
    const oneDrive = path.join(options.home, 'OneDrive');
    suggested = teamFolder(oneDrive, SHARED_FOLDER);
    const otherDrive = path.join(options.home, 'OtherDrive');
    mkdirSync(path.join(otherDrive, SHARED_FOLDER, 'changes-fixture-_-0001.jsonl'), { recursive: true });
    options.install = resolveInstall({
      appData: options.home,
      env: { PUNCHLIST_HOME: options.home, OneDrive: oneDrive, OneDriveConsumer: otherDrive },
    });
  });
}, processTimeout);

test('an idle switch retires the old runtime and saves the new folder on this PC', async () => {
  await withCatalogHost(async (host, options) => {
    const old = host.active()!;
    const place = old.store.services.place;
    expect(place).toBeDefined();
    expect(await place!.use(options.folder)).toEqual(ok(undefined));
    expect(host.active()).toBe(old);
    const candidate = teamFolder(options.home, 'replacement');
    expect(await place!.use(candidate)).toEqual(ok(undefined));
    expect(old.retired.aborted).toBe(true);
    expect(host.active()?.folder).toBe(candidate);
    expect(options.install.places().sharedPath).toBe(candidate);
    const status = resultValue(await host.active()!.store.services.place!.get());
    expect(status.path).toBe(candidate);
  });
}, processTimeout);

test('a replacement folder must already hold Punchlist records', async () => {
  await withCatalogHost(async (host, { home, folder, install }) => {
    const old = host.active()!;
    const place = old.store.services.place;
    expect(place).toBeDefined();
    const empty = path.join(home, 'empty');
    mkdirSync(empty);
    const noRecords = path.join(home, 'not-punchlist');
    mkdirSync(path.join(noRecords, 'changes-fixture-_-0001.jsonl'), { recursive: true });
    const missing = path.join(home, 'missing');
    for (const candidate of [empty, missing, noRecords]) {
      expect(await place!.use(candidate)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
    expect(old.retired.aborted).toBe(false);
    expect(host.active()).toBe(old);
    expect(install.places().sharedPath).toBe(folder);
    expect(existsSync(missing)).toBe(false);
  });
}, processTimeout);

const connected = () => new AbortController().signal;

function reserve(host: RunningHost, folder: string) {
  return host.accept(async ({ store }) => ok(await store.services.place!.use(folder)));
}

test('a switch is refused while another command is in flight', async () => {
  await withCatalogHost(async (host, { home }) => {
    const old = host.active()!;
    expect(old.store.services.place).toBeDefined();
    const candidate = teamFolder(home, 'replacement');
    const started = gate<void>();
    const finish = gate<void>();
    const work = host.accept(async () => {
      started.resolve();
      await finish.promise;
      return ok(undefined);
    });
    try {
      await waitForStep(started.promise, 'the command in flight to start');
      await host.withReply(async () => {
        const result = resultValue(await reserve(host, candidate));
        expect(result).toEqual({
          ok: false,
          error: { kind: 'rejected', message: 'The Punchlist folder can’t change while a command is running.' },
        });
        return ok(result);
      }, connected());
      expect(host.active()).toBe(old);
      expect(old.retired.aborted).toBe(false);
    } finally {
      finish.resolve();
      await work;
    }
  });
}, processTimeout);

test('an admitted switch finishes after dispatch unwinds without draining itself', async () => {
  await withCatalogHost(async (host, { home, install, folder }) => {
    const old = host.active()!;
    expect(old.store.services.place).toBeDefined();
    const candidate = teamFolder(home, 'replacement');
    const finishDispatch = gate<void>();
    const reserved = gate<void>();
    const reply = host.withReply(async () => {
      const result = await reserve(host, candidate);
      expect(result).toEqual(ok(ok(undefined)));
      reserved.resolve();
      await finishDispatch.promise;
      return result;
    }, connected());
    try {
      await waitForStep(Promise.race([reserved.promise, reply]), 'the dispatch to reserve a switch');
      expect(host.active()).toBe(old);
      expect(old.retired.aborted).toBe(false);
      expect(install.places().sharedPath).toBe(folder);
      expect(await host.accept(async () => ok(undefined))).toMatchObject({ ok: false });
    } finally {
      finishDispatch.resolve();
      expect((await reply).switchResult).toEqual(ok(undefined));
    }
    expect(old.retired.aborted).toBe(true);
    expect(host.active()?.folder).toBe(candidate);
    expect(install.places().sharedPath).toBe(candidate);
  });
}, processTimeout);

test('a peer abort before finalization cancels the switch and reopens admission', async () => {
  await withCatalogHost(async (host, { home }) => {
    const old = host.active()!;
    expect(old.store.services.place).toBeDefined();
    const candidate = teamFolder(home, 'replacement');
    const peer = new AbortController();
    const reply: FolderReply<unknown> = await host.withReply(async () => {
      const result = await reserve(host, candidate);
      expect(result).toEqual(ok(ok(undefined)));
      peer.abort();
      return result;
    }, peer.signal);
    expect(reply.switchResult).toBeUndefined();
    expect(reply.skippedFolder).toBe(candidate);
    const lines: string[] = [];
    const at = '2026-01-01T00:00:00Z';
    const log = hostEventLog({ stderr: (line) => lines.push(line), now: () => at });
    reportFolderSwitch(log, reply);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { at, event: 'folderSwitchRequesterLeft', folder: candidate },
    ]);
    expect(host.active()).toBe(old);
    expect(old.retired.aborted).toBe(false);
    expect(await host.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
}, processTimeout);

test('a replacement that fails to start leaves the saved folder active', async () => {
  await withCatalogHost(async (host, { home, folder, install, backendOptions }) => {
    const old = host.active()!;
    const candidate = teamFolder(home, 'blocked');
    const compose = backendOptions.getMockImplementation()!;
    backendOptions.mockImplementation((target) => {
      if (target === candidate) throw new Error('Could not start the replacement');
      return compose(target);
    });
    const switched = await host.withReply(async () => {
      const result = await reserve(host, candidate);
      expect(result).toEqual(ok(ok(undefined)));
      return result;
    }, connected());
    expect(switched.switchResult).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(old.retired.aborted).toBe(true);
    expect(host.active()?.folder).toBe(folder);
    expect(install.places().sharedPath).toBe(folder);
    expect(await host.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
}, processTimeout);

test('a candidate removed before finalization is not recreated or selected', async () => {
  await withCatalogHost(async (host, { home, folder, install }) => {
    const old = host.active()!;
    const candidate = teamFolder(home, 'removed');
    const switched = await host.withReply(async () => {
      const result = await reserve(host, candidate);
      expect(result).toEqual(ok(ok(undefined)));
      rmSync(candidate, { recursive: true });
      return result;
    }, connected());
    expect(switched.switchResult).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(existsSync(candidate)).toBe(false);
    expect(host.active()).toBe(old);
    expect(install.places().sharedPath).toBe(folder);
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
test('a rejected change returns its cause after admission unwinds and releases the reservation', async () => {
  await withCatalogHost(async (host, { folder }) => {
    const requests = hostFolderRequests(host.active, async () => {
      throw new Error('replacement backend refused', { cause: new Error('EIO: records-47') });
    });
    const peer = new AbortController();
    const reply = await requests.withReply(
      () => requests.accept(async () => {
        resultValue(await requests.use(folder));
        return ok(ok({ path: folder }));
      }),
      peer.signal,
    );
    expect(reply).toMatchObject({
      switchResult: {
        ok: false,
        error: {
          kind: 'failed',
          message: 'The Punchlist host request failed: replacement backend refused: EIO: records-47',
        },
      },
    });
    expect(await requests.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
});

test.each([false, true])('a failed dispatch releases the reservation (admitted: %s)', async (admitted) => {
  await withCatalogHost(async (host, { folder }) => {
    const change = async () => {
      throw new Error('A failed dispatch must not start the switch');
    };
    const requests = hostFolderRequests(host.active, change);
    const failure = fail(rejected('Fixture rejected the reserved switch'));
    const result = admitted ? ok(failure) : failure;
    const reply = await requests.withReply(async () => {
      await requests.accept(async () => {
        resultValue(await requests.use(folder));
        return ok(undefined);
      });
      return result;
    }, connected());
    expect(reply).toEqual({ result });
    expect(await requests.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
});

test('a runtime that vanishes before finalization gives an unavailable result', async () => {
  await withCatalogHost(async (host, { folder }) => {
    let runtime = host.active();
    const requests = hostFolderRequests(() => runtime, async () => ok(undefined));
    const reply = await requests.withReply(async () => {
      const result = await requests.accept(async () => ok(await requests.use(folder)));
      runtime = null;
      return result;
    }, connected());
    expect(reply.switchResult).toEqual({
      ok: false,
      error: { kind: 'rejected', reason: 'unavailable', message: 'The Punchlist folder cannot be changed right now.' },
    });
  });
});

test('folder discovery reports a failed read rather than a settled list', async () => {
  const install = resolveInstall({ appData: '/fixture', env: {} });
  const error = new Error('Discovery failed', { cause: new Error('Registry read denied for mount-738') });
  const place = hostPlace(
    { ...install, findTeamFolders: async () => { throw error; } },
    () => ({ path: null }),
    async () => ok(undefined),
  );
  await expect(place.get()).resolves.toEqual({
    ok: false, error: { kind: 'failed', message: 'Discovery failed: Registry read denied for mount-738' },
  });
});
