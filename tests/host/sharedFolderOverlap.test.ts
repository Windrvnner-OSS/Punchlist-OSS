// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { TeamFolder } from '../../src/app/actions/teamFolder';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { ok, resultValue, unavailable } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { hostPlace } from '../../src/host/hostPlace';
import { hostSetup } from '../../src/host/hostSetup';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture, processTimeout } from './hostLifecycleHarness';
import { expectOk } from '../expectOk';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

function expectOverlap(result: { ok: boolean } | undefined, chosen: string, root: string) {
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('overlap') } });
  expect(result).toMatchObject({ error: { message: expect.stringContaining(chosen) } });
  expect(result).toMatchObject({ error: { message: expect.stringContaining(root) } });
}

test.each(['inside', 'equal', 'ancestor', 'work alias', 'preferences', 'profile'])(
  'the host refuses a shared folder that overlaps its %s path before reserving the switch',
  async (location) => {
    const options = fixture();
    const { home, install, folder } = options;
    const { localPath, workPath, libreOfficeProfile } = install.places();
    const alias = path.join(home, 'work-alias');
    fs.mkdirSync(workPath);
    fs.symlinkSync(workPath, alias, 'junction');
    const paths: Record<string, [string, string]> = {
      inside: [path.join(localPath, 'team'), localPath],
      equal: [localPath, localPath],
      ancestor: [home, localPath],
      'work alias': [alias, workPath],
      preferences: [install.preferencesPath, install.preferencesPath],
      profile: [libreOfficeProfile, libreOfficeProfile],
    };
    const [chosen, root] = paths[location];
    const team = nodeFolder(chosen, undefined, 'shared');
    await team.write('changes-overlap-_-0001.jsonl', '');
    const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
    try {
      const old = host.active();
      const reply = await host.withReply(async () => {
        return ok(await host.accept(({ store }) => TeamFolder.run(store, { folder: chosen })));
      }, new AbortController().signal);
      expectOverlap(resultValue(reply.result), chosen, root);
      expect(reply.switchResult).toBeUndefined();
      expect(host.active()).toBe(old);
      expect(install.places().sharedPath).toBe(folder);
    } finally {
      await host.close();
    }
  }, processTimeout,
);

test('startup enters setup for an overlapping saved folder without opening or changing it', async () => {
  const options = fixture();
  const { folder, install } = options;
  const { localPath } = install.places();
  const destination = path.join(localPath, 'elsewhere');
  fs.renameSync(folder, destination);
  fs.symlinkSync(destination, folder, 'junction');
  const settings = path.join(localPath, 'settings.json');
  const kept = JSON.stringify({ sharedFolder: folder, indexAtOnce: true });
  fs.writeFileSync(settings, kept);
  const team = nodeFolder(destination);
  await team.write('private.txt', 'keep this');
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    expect(host.inSetup()).toBe(true);
    expect(host.active()).toBeNull();
    expect(options.backendOptions).not.toHaveBeenCalled();
    const noSignIn = async () => unavailable('This test only serves the team folder command');
    const signin = { status: noSignIn, signIn: noSignIn, paste: noSignIn };
    const setup = hostSetup({ place: host.place, signin });
    const teamCommand = (folder?: string) => setup({
      method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: folder === undefined ? {} : { folder } },
    });
    expect(await teamCommand()).toMatchObject({
      ok: true,
      value: { data: { path: null, missing: expect.stringContaining('punchlist team --folder <path>') } },
    });
    expectOverlap(await teamCommand(folder), folder, localPath);
    expect(fs.readFileSync(settings, 'utf8')).toBe(kept);
    const next = path.join(options.home, 'new-team');
    expect(await teamCommand(next)).toMatchObject({ ok: true, value: { data: { path: next } } });
    expect(host.inSetup()).toBe(false);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ sharedFolder: next, indexAtOnce: true });
    expect(team.read('private.txt')).toBe('keep this');
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

test('setup refuses an overlapping folder before creating it or saving settings', async () => {
  const options = fixture();
  const { localPath } = options.install.places();
  const settings = path.join(localPath, 'settings.json');
  fs.unlinkSync(settings);
  const chosen = path.join(localPath, 'missing', 'team');
  const host = resultValue(await startHost({ ...options, storeServices: hostServices, allowNoFolder: true }));
  try {
    expectOverlap(await host.place.use(chosen), chosen, localPath);
    expect(fs.existsSync(path.dirname(chosen))).toBe(false);
    expect(fs.existsSync(settings)).toBe(false);
  } finally {
    await host.close();
  }
}, processTimeout);

test('the settings writer refuses a shared folder alias into local storage', () => {
  const { home, install } = fixture();
  const { localPath } = install.places();
  const settings = path.join(localPath, 'settings.json');
  const kept = fs.readFileSync(settings);
  const alias = path.join(home, 'local-alias');
  fs.symlinkSync(localPath, alias, 'junction');
  expect(() => saveSharedFolder(localPath, alias)).toThrow('overlap');
  expect(fs.readFileSync(settings)).toEqual(kept);
});

test('a switch rechecks an alias after reservation before retiring the running folder', async () => {
  const options = fixture();
  const { localPath } = options.install.places();
  const alias = path.join(options.home, 'candidate');
  const original = path.join(options.home, 'external');
  const privateTeam = path.join(localPath, 'team');
  for (const chosen of [original, privateTeam]) {
    nodeFolder(chosen, undefined, 'shared').write('changes-overlap-_-0001.jsonl', '');
  }
  fs.symlinkSync(original, alias, 'junction');
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    const old = host.active();
    const outcome = await host.withReply(async () => {
      const admitted = await host.accept(({ store }) => TeamFolder.run(store, { folder: alias }));
      expectOk(admitted);
      fs.unlinkSync(alias);
      fs.symlinkSync(privateTeam, alias, 'junction');
      return ok(admitted);
    }, new AbortController().signal);
    expectOk(resultValue(outcome.result));
    expectOverlap(outcome.switchResult, alias, localPath);
    expect(host.active()).toBe(old);
    expect(options.install.places().sharedPath).toBe(options.folder);
  } finally {
    await host.close();
  }
}, processTimeout);


test('a selection whose path cannot be inspected fails without reporting a confirmed overlap', async () => {
  const options = fixture();
  const { install, folder } = options;
  const chosen = path.join(options.home, 'candidate');
  const switchTo = vi.fn(async () => unavailable('Unexpected switch'));
  const place = hostPlace(install, () => ({ path: folder }), switchTo);
  const realpath = fs.realpathSync.native;
  const fault = Object.assign(new Error('EIO: path inspection unavailable'), { code: 'EIO' });
  const inspect = vi.spyOn(fs.realpathSync, 'native').mockImplementation((file, settings) => {
    if (file === chosen) throw fault;
    return realpath(file, settings);
  });
  try {
    expect(await place.use(chosen)).toMatchObject({
      ok: false, error: { kind: 'failed', message: expect.stringMatching(/Could not check.*EIO: path inspection/) },
    });
    expect(switchTo).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
    options.clean();
  }
});
