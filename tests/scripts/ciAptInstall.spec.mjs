import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../../scripts/ci-apt-install.sh', import.meta.url));
const packages = ['fixture-writer', 'fixture-calc'];
const update = 'apt-get update';
const download = 'apt-get install -y --no-install-recommends --download-only fixture-writer fixture-calc';
const install = 'apt-get install -y --no-install-recommends fixture-writer fixture-calc';
const recover = 'dpkg --configure -a';

// Run each deadline second as 10 ms while keeping GNU timeout's real signals and exit codes.
const scaledTimeout = `#!/bin/sh
if [ "$1" = -k ]; then
  grace="$2"
  limit="$3"
  shift 3
  exec /usr/bin/timeout -k "$grace"e-2 "$limit"e-2 "$@"
fi
limit="$1"
shift
exec /usr/bin/timeout "$limit"e-2 "$@"
`;

const packageCommand = String.raw`
import { appendFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

process.on('SIGTERM', () => {});
const args = process.argv.slice(2);
const command = args.join(' ');
const { PUNCHLIST_APT_CALLS, PUNCHLIST_APT_STALL } = process.env;
appendFileSync(PUNCHLIST_APT_CALLS, command + '\n');
if (PUNCHLIST_APT_STALL && command.startsWith(PUNCHLIST_APT_STALL)) {
  await setTimeout(3_000);
  appendFileSync(PUNCHLIST_APT_CALLS, 'finished ' + command + '\n');
} else if (PUNCHLIST_APT_STALL === 'dpkg --configure' && command.startsWith('apt-get install')) {
  process.exitCode = 1;
}
`;

/** The real tools a script step needs to copy files; everything else on the path is a stand-in. */
const copyTools = { cp: '/bin/cp', mkdir: '/bin/mkdir', chown: '/bin/chown', id: '/usr/bin/id' };

/** A run of the installer; `cache` and `archives` hold package files by name, and `status` is the exit code it should give. */
function runInstaller(context, { stall = '', status = 1, cache, archives } = {}) {
  const room = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-apt-'));
  context.after(() => fs.rmSync(room, { recursive: true, force: true }));
  const calls = path.join(room, 'calls');
  const stub = path.join(room, 'package-command.mjs');
  const bin = path.join(room, 'bin');
  const cacheDir = path.join(room, 'cache');
  const archiveDir = path.join(room, 'archives');
  fs.mkdirSync(bin);
  fs.mkdirSync(archiveDir);
  for (const name of archives ?? []) fs.writeFileSync(path.join(archiveDir, name), '');
  if (cache) fs.mkdirSync(cacheDir);
  for (const name of cache ?? []) fs.writeFileSync(path.join(cacheDir, name), '');
  fs.writeFileSync(calls, '');
  fs.writeFileSync(stub, packageCommand);
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'timeout'), scaledTimeout, { mode: 0o755 });
  for (const [name, real] of Object.entries(copyTools)) fs.symlinkSync(real, path.join(bin, name));
  for (const name of ['apt-get', 'dpkg']) {
    const command = `#!/bin/sh\nexec "$PUNCHLIST_APT_NODE" "$PUNCHLIST_APT_STUB" ${name} "$@"\n`;
    fs.writeFileSync(path.join(bin, name), command, { mode: 0o755 });
  }

  const result = spawnSync('/bin/sh', [installer, ...packages], {
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
    env: {
      PATH: bin,
      PUNCHLIST_APT_NODE: process.execPath,
      PUNCHLIST_APT_STUB: stub,
      PUNCHLIST_APT_CALLS: calls,
      PUNCHLIST_APT_STALL: stall,
      PUNCHLIST_APT_ARCHIVES: archiveDir,
      ...(cache ? { PUNCHLIST_APT_CACHE: cacheDir } : {}),
    },
  });
  assert.ifError(result.error);
  const log = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(log, /^finished /m, `The stalled command reached the end of its wait\n${log}`);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return { calls: log.trimEnd().split('\n'), cached: fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [], archived: fs.readdirSync(archiveDir) };
}

const runCalls = (context, options) => runInstaller(context, options).calls;
const retried = (step) => [update, step, recover, update, step, recover, update, step];

test('cuts off apt-get update when it ignores SIGTERM', (context) => {
  assert.deepEqual(runCalls(context, { stall: 'apt-get update' }), [update, recover, update, recover, update]);
});

test('cuts off the package download when it ignores SIGTERM', (context) => {
  assert.deepEqual(runCalls(context, { stall: download }), retried(download));
});

test('cuts off the install of downloaded packages when it ignores SIGTERM', (context) => {
  assert.deepEqual(runCalls(context, { stall: install }), [
    update, download, install, recover, update, download, install, recover, update, download, install,
  ]);
});

test('cuts off dpkg recovery when it ignores SIGTERM', (context) => {
  assert.deepEqual(runCalls(context, { stall: 'dpkg --configure' }), retried(download));
});

test('installs once the download has finished', (context) => {
  assert.deepEqual(runCalls(context, { status: 0 }), [update, download, install]);
});

test('puts cached packages in the archive before the download and the downloaded ones in the cache after it', (context) => {
  const run = runInstaller(context, { status: 0, cache: ['old.deb'], archives: ['new.deb'] });
  assert.deepEqual(run.calls, [update, download, install]);
  assert.deepEqual(run.archived.sort(), ['new.deb', 'old.deb']);
  assert.deepEqual(run.cached.sort(), ['new.deb', 'old.deb']);
});

test('leaves a package that is not downloaded out of the cache when the download is cut off', (context) => {
  const run = runInstaller(context, { stall: download, cache: [], archives: ['half.deb'] });
  assert.deepEqual(run.cached, []);
});
