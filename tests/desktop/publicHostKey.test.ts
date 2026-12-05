// @vitest-environment node
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { resolveInstall, type Install } from '../../src/host/install';
import { installIdentity } from '../../src/host/ownership';
import { publishPublicHostKey, readPublicHostKey } from '../../src/host/publicHostKey';

let root: string;
let install: Install;
let installId: string;
let record: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'punchlist-public-key-'));
  install = resolveInstall({ appData: root, env: {} });
  installId = await installIdentity(install);
  record = join(install.home, 'public-host-key');
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('publishes a fresh local record at each start and leaves no temporary file', async () => {
  const first = await publishPublicHostKey(install, installId);
  expect(first).toHaveLength(32);
  expect(await readPublicHostKey(install, installId)).toEqual(first);
  const second = await publishPublicHostKey(install, installId);
  expect(second).not.toEqual(first);
  expect(await readPublicHostKey(install, installId)).toEqual(second);
  expect(await readdir(install.home)).toEqual(['public-host-key']);
}, 30_000);

test('a missing record fails closed', async () => {
  await expect(readPublicHostKey(install, installId)).rejects.toThrow();
});

test('publication failure removes its temporary record', async () => {
  await mkdir(record);
  await expect(publishPublicHostKey(install, installId)).rejects.toThrow();
  expect(await readdir(install.home)).toEqual(['public-host-key']);
}, 30_000);

if (process.platform === 'linux') {
  test('a Linux record remains private under a shared parent and rejects wider permissions', async () => {
    await chmod(install.home, 0o777);
    await publishPublicHostKey(install, installId);
    const metadata = await stat(record);
    expect(metadata.mode & 0o777).toBe(0o600);
    expect(metadata.uid).toBe(process.getuid!());
    await chmod(record, 0o640);
    await expect(readPublicHostKey(install, installId)).rejects.toThrow();
  });

  test('Linux rejects a symlink to a private file instead of following it', async () => {
    const other = join(install.home, 'other');
    await writeFile(other, Buffer.alloc(32), { mode: 0o600 });
    await symlink(other, record);
    await expect(readPublicHostKey(install, installId)).rejects.toThrow();
  });

  test.each([31, 33])('rejects a Linux record of %i bytes', async (size) => {
    await writeFile(record, Buffer.alloc(size), { mode: 0o600 });
    await expect(readPublicHostKey(install, installId)).rejects.toThrow();
  });
}
