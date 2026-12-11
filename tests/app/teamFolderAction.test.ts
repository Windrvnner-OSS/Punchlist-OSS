// @vitest-environment node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createCatalogSession, type ActionOutcome } from '../../src/app/dispatchCatalog';
import { ok, resultValue, type Result } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import type { RunningHost } from '../../src/host/lifecycle';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { fixture } from '../host/hostLifecycleHarness';
import { gate } from '../fixtures/gate';

const status = (path: string) => ({ path, found: [], suggested: null });
const action = (path: string) => ok({ kind: 'action', data: status(path) });

function dispatchTeamFolder(host: RunningHost, input: { folder?: string }) {
  return host.accept(async ({ store, retired }) => {
    const session = createCatalogSession(store, retired);
    try {
      return await session.dispatch({ name: 'TeamFolder', input });
    } finally {
      session.dispose();
    }
  });
}

async function dispatch(host: RunningHost, input: { folder?: string } = {}, beforeReply?: () => void) {
  const { result, switchResult } = await host.withReply(async () => {
    const result = await dispatchTeamFolder(host, input);
    beforeReply?.();
    return ok(result);
  }, new AbortController().signal);
  return switchResult && !switchResult.ok ? switchResult : resultValue(result);
}

function replacement(home: string) {
  const folder = path.join(home, 'replacement');
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'changes-fixture-_-0001.jsonl'), '');
  return folder;
}

test('reads the current Punchlist folder and treats the same path as a no-op', async () => {
  await withCatalogHost(async (host, { folder }) => {
    const first = host.active();
    expect(await dispatch(host)).toEqual(action(folder));
    expect(await dispatch(host, { folder })).toEqual(action(folder));
    expect(host.active()).toBe(first);
  });
});

test('returns the selected folder and switches only this PC before replying', async () => {
  await withCatalogHost(async (host, { folder, home, install }) => {
    const otherPc = fixture();
    saveSharedFolder(otherPc.install.places().localPath, folder);
    const first = host.active()!;
    const next = replacement(home);
    expect(await dispatch(host, { folder: next }, () => {
      expect(host.active()).toBe(first);
      expect(install.places().sharedPath).toBe(folder);
    })).toEqual(action(next));
    expect(first.retired.aborted).toBe(true);
    expect(await dispatch(host)).toEqual(action(next));
    expect(install.places().sharedPath).toBe(next);
    expect(otherPc.install.places().sharedPath).toBe(folder);
  });
});

test('the next TeamFolder read reports the active folder after a replacement fails', async () => {
  await withCatalogHost(async (host, { home, folder, backendOptions }) => {
    const candidate = replacement(home);
    backendOptions.mockImplementationOnce(() => {
      throw new Error('Could not start the replacement');
    });
    const settled = gate<void>();
    let nextRead!: Promise<Result<ActionOutcome>>;
    const switched = await host.withReply(async () => {
      const result = await dispatchTeamFolder(host, { folder: candidate });
      expect(result).toEqual(action(candidate));
      // A follow-up can inherit the reply's async context even after the switch has settled.
      nextRead = settled.promise.then(() => dispatchTeamFolder(host, {}));
      return ok(result);
    }, new AbortController().signal);
    settled.resolve();
    expect(switched.switchResult).toEqual({
      ok: false, error: { kind: 'failed', message: 'That folder can’t be used: Could not start the replacement' },
    });
    expect(host.active()?.folder).toBe(folder);
    expect(await nextRead).toEqual(action(folder));
  });
});

test('refuses a missing path or a folder without records and tells the caller what to pass', async () => {
  await withCatalogHost(async (host, { folder, home }) => {
    const stray = path.join(home, 'stray');
    mkdirSync(stray);
    writeFileSync(path.join(stray, 'notes.txt'), 'not a Punchlist record');
    for (const candidate of [path.join(home, 'missing'), stray]) {
      expect(await dispatch(host, { folder: candidate })).toMatchObject({
        ok: false, error: { kind: 'invalid', message: expect.stringContaining('Pass the path of a Punchlist folder.') },
      });
    }
    expect(await dispatch(host)).toEqual(action(folder));
  });
});

test('refuses a switch while another command is running', async () => {
  await withCatalogHost(async (host, { home, folder }) => {
    const next = replacement(home);
    const finish = gate<void>();
    const work = host.accept(async () => {
      await finish.promise;
      return ok(undefined);
    });
    try {
      expect(await dispatch(host, { folder: next })).toEqual({
        ok: false,
        error: { kind: 'rejected', message: 'The Punchlist folder can’t change while a command is running.' },
      });
    } finally {
      finish.resolve();
      await work;
    }
    expect(await dispatch(host)).toEqual(action(folder));
  });
});
