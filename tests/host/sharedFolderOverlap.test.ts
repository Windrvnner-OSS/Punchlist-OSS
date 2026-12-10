// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { TeamFolder } from '../../src/app/actions/teamFolder';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { resultValue } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture, processTimeout } from './hostLifecycleHarness';

function expectOverlap(result: Awaited<ReturnType<typeof startHost>> | { ok: boolean }, chosen: string, root: string) {
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('overlap') } });
  expect(result).toMatchObject({ error: { message: expect.stringContaining(chosen) } });
  expect(result).toMatchObject({ error: { message: expect.stringContaining(root) } });
}

test.each(['inside', 'equal', 'ancestor', 'work alias', 'preferences', 'profile'])(
  'the host refuses a shared folder that overlaps its %s path before acknowledging the switch',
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
        const result = await host.accept(({ store }) => TeamFolder.run(store, { folder: chosen }));
        expectOverlap(result, chosen, root);
        return true;
      });
      expect(reply.ok).toBe(true);
      expect(host.active()).toBe(old);
      expect(install.places().sharedPath).toBe(folder);
    } finally {
      await host.close();
    }
  }, processTimeout,
);

test('startup reports a saved path retargeted into local storage and preserves the settings and files', async () => {
  const options = fixture();
  const { folder, install } = options;
  const { localPath } = install.places();
  const destination = path.join(localPath, 'elsewhere');
  fs.renameSync(folder, destination);
  fs.symlinkSync(destination, folder, 'junction');
  const settings = path.join(localPath, 'settings.json');
  const kept = fs.readFileSync(settings);
  const team = nodeFolder(destination);
  await team.write('private.txt', 'keep this');
  const started = await startHost({ ...options, storeServices: hostServices, allowNoFolder: true });
  if (started.ok) await started.value.close();
  expectOverlap(started, folder, localPath);
  expect(options.backendOptions).not.toHaveBeenCalled();
  expect(fs.readFileSync(settings)).toEqual(kept);
  expect(team.read('private.txt')).toBe('keep this');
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

test('a switch rechecks an alias after acknowledgment before retiring the running folder', async () => {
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
      expect(admitted.ok).toBe(true);
      fs.unlinkSync(alias);
      fs.symlinkSync(privateTeam, alias, 'junction');
      return true;
    });
    expectOverlap(outcome, alias, localPath);
    expect(host.active()).toBe(old);
    expect(options.install.places().sharedPath).toBe(options.folder);
  } finally {
    await host.close();
  }
}, processTimeout);
