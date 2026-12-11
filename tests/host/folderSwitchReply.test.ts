// @vitest-environment node
import { waitedTestTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { HostConnection } from '../../src/host/connect';
import { hostLogText } from '../../src/host/hostLog';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { writeFrame } from '../../src/host/socketFrames';
import {
  buildFixture, cleanFixture, fixture, fixtureCall, fixtureConnector, fixturePeer, output, processHost,
  processTimeout, registerLifecycleHostCleanup, seed,
} from './hostLifecycleHarness';

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture(), processTimeout);

const replacementDiagnostic = 'That folder can’t be used: replacement backend refused: EIO: records-47';

function select(folder: string) {
  return { name: 'TeamFolder', input: { folder } };
}

test('a refused replacement replies once with its boot failure and keeps the original folder', async () => {
  const original = fixture();
  const replacement = fixture();
  const record = await seed(original);
  await seed(replacement);
  const host = await processHost(original, undefined, refusal(replacement.folder));
  const { socket, frames } = await fixturePeer(original);
  try {
    await writeFrame(socket, {
      kind: 'request', id: 'switch', method: 'catalog.dispatch', payload: select(replacement.folder),
    });
    expect((await frames.next()).value).toEqual({
      kind: 'response', id: 'switch', payload: { ok: false, error: { kind: 'failed', message: replacementDiagnostic } },
    });
    expect(original.install.places().sharedPath).toBe(original.folder);
    const connect = await fixtureConnector(output);
    const caller = resultValue(await connect(original.install));
    try {
      expect(await caller.catalog.dispatch({ name: 'TeamFolder', input: {} }))
        .toMatchObject({ ok: true, value: { data: { path: original.folder } } });
      await fixtureCall(host, 'load', record.dealId);
      expect(await fixtureCall(host, 'snapshot'))
        .toMatchObject({ questions: { [record.questionId]: { text: 'Original' } } });
    } finally {
      await caller.close();
    }
    await host.close();
    for await (const frame of frames) {
      expect(frame).not.toMatchObject({ kind: 'response', id: 'switch' });
    }
  } finally {
    socket.destroy();
    await host.close();
  }
}, processTimeout);

async function withSwitch(
  check: (context: {
    original: ReturnType<typeof fixture>;
    replacement: ReturnType<typeof fixture>;
    host: Awaited<ReturnType<typeof processHost>>;
    caller: HostConnection;
  }) => Promise<void>,
  faults: (replacement: string) => NodeJS.ProcessEnv = () => ({}),
) {
  const original = fixture();
  const replacement = fixture();
  await seed(original);
  await seed(replacement);
  const host = await processHost(original, undefined, faults(replacement.folder));
  try {
    const connect = await fixtureConnector(output);
    const caller = resultValue(await connect(original.install));
    try {
      await check({ original, replacement, host, caller });
    } finally {
      await caller.close();
    }
  } finally {
    await host.close();
  }
}

function refusal(folder: string) {
  return { PUNCHLIST_FIXTURE_REFUSE_FOLDER: folder, PUNCHLIST_FIXTURE_SWITCH_DIAGNOSTICS: '1' };
}

test('a successful reply names a folder that is already saved and active', async () => {
  await withSwitch(async ({ original, replacement, caller }) => {
    expect(await caller.catalog.dispatch(select(replacement.folder)))
      .toMatchObject({ ok: true, value: { data: { path: replacement.folder } } });
    expect(original.install.places().sharedPath).toBe(replacement.folder);
    expect(await caller.catalog.dispatch({ name: 'TeamFolder', input: {} }))
      .toMatchObject({ ok: true, value: { data: { path: replacement.folder } } });
  });
}, processTimeout);

test('a failed inner dispatch releases its reservation without composing the replacement', async () => {
  await withSwitch(async ({ original, replacement, host, caller }) => {
    expect(await host.control.next('composed')).toBe(original.folder);
    const nextComposition = host.control.next('composed');
    expect(await caller.catalog.dispatch(select(replacement.folder))).toEqual({
      ok: false, error: { kind: 'rejected', message: 'Fixture rejected the reserved switch' },
    });
    expect(await host.control.next('provisional switch'))
      .toMatchObject({ ok: true, value: { data: { path: replacement.folder } } });
    expect(original.install.places().sharedPath).toBe(original.folder);
    expect(await caller.catalog.dispatch({ name: 'TeamFolder', input: {} }))
      .toMatchObject({ ok: true, value: { data: { path: original.folder } } });
    await host.close();
    expect(await Promise.race([nextComposition, host.eof])).toBeUndefined();
  }, () => ({ PUNCHLIST_FIXTURE_CATALOG_BARRIER: 'switch inner failure' }));
}, processTimeout);

test('a refusal reports the failed immediate restoration and recovery reopens the saved folder', async () => {
  await withSwitch(async ({ original, replacement, caller }) => {
    const restored = 'Restoring the previous folder failed: previous backend refused: EIO: restore-48';
    expect(await caller.catalog.dispatch(select(replacement.folder))).toEqual({
      ok: false, error: { kind: 'failed', message: `${replacementDiagnostic}. ${restored}` },
    });
    expect(original.install.places().sharedPath).toBe(original.folder);
    await vi.waitFor(async () => {
      expect(await caller.catalog.dispatch({ name: 'TeamFolder', input: {} }))
        .toMatchObject({ ok: true, value: { data: { path: original.folder } } });
    }, { timeout: processTimeout, interval: 250 });
  }, (folder) => ({ ...refusal(folder), PUNCHLIST_FIXTURE_REFUSE_RESTORE: '1' }));
}, waitedTestTimeout);

function hostLog(original: ReturnType<typeof fixture>) {
  const { localPath } = original.install.places();
  return readdirSync(localPath)
    .filter((file) => /^host\..+\.log$/.test(file))
    .map((file) => hostLogText(path.join(localPath, file)))
    .join('\n');
}

test.each([false, true])('a detached switch finishes and logs its outcome (refusal: %s)', async (refused) => {
  await withSwitch(async ({ original, replacement, host, caller }) => {
    const { socket } = await fixturePeer(original);
    const detachedWrite = host.control.next('detached response write');
    try {
      await writeFrame(socket, {
        kind: 'request', id: 'detached switch', method: 'catalog.dispatch', payload: select(replacement.folder),
      });
      await host.control.next('journal scan');
      socket.destroy();
      await host.control.next('public detach');
      host.control.send('release boot');
      const active = refused ? original.folder : replacement.folder;
      const event = refused ? 'folderSwitchFailed' : 'folderSwitched';
      await vi.waitFor(() => expect(hostLog(original)).toContain(`"event":"${event}"`), { timeout: processTimeout });
      expect(original.install.places().sharedPath).toBe(active);
      expect(await caller.catalog.dispatch({ name: 'TeamFolder', input: {} }))
        .toMatchObject({ ok: true, value: { data: { path: active } } });
      await host.close();
      expect(await Promise.race([detachedWrite, host.eof])).toBeUndefined();
      if (refused) expect(hostLog(original)).toContain(replacementDiagnostic);
    } finally {
      socket.destroy();
      host.control.send('release boot');
    }
  }, (folder) => ({
    ...(refused ? refusal(folder) : {}),
    PUNCHLIST_FIXTURE_HOLD_SWITCH: folder,
  }));
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
