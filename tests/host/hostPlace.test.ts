// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { waitForStep } from '../deadlines';
import { hostPlace } from '../../src/host/hostPlace';
import { ok, resultValue } from '../../src/domain/result';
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
        const refused = await host.accept(({ store }) => store.services.place!.use(candidate));
        expect(refused).toEqual({
          ok: false,
          error: { kind: 'rejected', message: 'The Punchlist folder can’t change while a command is running.' },
        });
        return false;
      });
      expect(host.active()).toBe(old);
      expect(old.retired.aborted).toBe(false);
    } finally {
      finish.resolve();
      await work;
    }
  });
}, processTimeout);

test('an admitted switch starts only after the reply is sent and does not drain itself', async () => {
  await withCatalogHost(async (host, { home, install, folder }) => {
    const old = host.active()!;
    expect(old.store.services.place).toBeDefined();
    const candidate = teamFolder(home, 'replacement');
    const acknowledged = gate<void>();
    const sending = gate<void>();
    const reply = host.withReply(async () => {
      expect(await host.accept(({ store }) => store.services.place!.use(candidate))).toEqual(ok(undefined));
      sending.resolve();
      await acknowledged.promise;
      return true;
    });
    try {
      await waitForStep(Promise.race([sending.promise, reply]), 'reply sending to begin');
      expect(host.active()).toBe(old);
      expect(old.retired.aborted).toBe(false);
      expect(install.places().sharedPath).toBe(folder);
      expect(await host.accept(async () => ok(undefined))).toMatchObject({ ok: false });
    } finally {
      acknowledged.resolve();
      await reply;
    }
    expect(old.retired.aborted).toBe(true);
    expect(host.active()?.folder).toBe(candidate);
    expect(install.places().sharedPath).toBe(candidate);
  });
}, processTimeout);

test('an unsent reply cancels the switch and reopens admission', async () => {
  await withCatalogHost(async (host, { home }) => {
    const old = host.active()!;
    expect(old.store.services.place).toBeDefined();
    const candidate = teamFolder(home, 'replacement');
    await host.withReply(async () => {
      expect(await host.accept(({ store }) => store.services.place!.use(candidate))).toEqual(ok(undefined));
      return false;
    });
    expect(host.active()).toBe(old);
    expect(old.retired.aborted).toBe(false);
    expect(await host.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
}, processTimeout);

test('a replacement that fails to start after acknowledgment leaves the saved folder active', async () => {
  await withCatalogHost(async (host, { home, folder, install, backendOptions }) => {
    const old = host.active()!;
    const candidate = teamFolder(home, 'blocked');
    const compose = backendOptions.getMockImplementation()!;
    backendOptions.mockImplementation((target) => {
      if (target === candidate) throw new Error('Could not start the replacement');
      return compose(target);
    });
    const switched = await host.withReply(async () => {
      expect(await host.accept(({ store }) => store.services.place!.use(candidate))).toEqual(ok(undefined));
      return true;
    });
    expect(switched).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(old.retired.aborted).toBe(true);
    expect(host.active()?.folder).toBe(folder);
    expect(install.places().sharedPath).toBe(folder);
    expect(await host.accept(async () => ok(undefined))).toEqual(ok(undefined));
  });
}, processTimeout);

test('a candidate removed before the reply is sent is not recreated or selected', async () => {
  await withCatalogHost(async (host, { home, folder, install }) => {
    const old = host.active()!;
    const candidate = teamFolder(home, 'removed');
    const switched = await host.withReply(async () => {
      expect(await host.accept(({ store }) => store.services.place!.use(candidate))).toEqual(ok(undefined));
      rmSync(candidate, { recursive: true });
      return true;
    });
    expect(switched).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(existsSync(candidate)).toBe(false);
    expect(host.active()).toBe(old);
    expect(install.places().sharedPath).toBe(folder);
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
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
