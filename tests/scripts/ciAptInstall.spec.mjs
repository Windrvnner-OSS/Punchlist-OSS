import assert from 'node:assert/strict';
import { runSync } from '../plainNodeSync.mjs';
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
import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

process.on('SIGTERM', () => {});
const args = process.argv.slice(2);
const command = args.join(' ');
const { PUNCHLIST_APT_CALLS, PUNCHLIST_APT_STALL, PUNCHLIST_APT_ARCHIVES, PUNCHLIST_APT_CACHE_DIR } = process.env;
const updateStatus = Number(process.env.PUNCHLIST_APT_UPDATE_STATUS || 0);
appendFileSync(PUNCHLIST_APT_CALLS, command + '\n');
const listing = (dir) => (existsSync(dir) ? readdirSync(dir).sort().join(',') : '');
// what the archive held when a download ran, and what the cache held when the real install ran
if (command.includes('--download-only')) {
  appendFileSync(PUNCHLIST_APT_CALLS, 'archive at download: ' + listing(PUNCHLIST_APT_ARCHIVES) + '\n');
  writeFileSync(PUNCHLIST_APT_ARCHIVES + '/fetched.deb', 'fetched');
} else if (command.startsWith('apt-get install')) {
  appendFileSync(PUNCHLIST_APT_CALLS, 'cache at install: ' + listing(PUNCHLIST_APT_CACHE_DIR) + '\n');
}
if (command === 'apt-get update') process.exitCode = updateStatus;
if (PUNCHLIST_APT_STALL && command.startsWith(PUNCHLIST_APT_STALL)) {
  await setTimeout(3_000);
  appendFileSync(PUNCHLIST_APT_CALLS, 'finished ' + command + '\n');
} else if (PUNCHLIST_APT_STALL === 'dpkg --configure' && command.startsWith('apt-get install')) {
  process.exitCode = 1;
}
`;

/** The real tools a script step needs to copy files; everything else on the path is a stand-in. */
const copyTools = {
  mkdir: '/bin/mkdir',
  chown: '/bin/chown',
  id: '/usr/bin/id',
};

// Simulate an older cp and allow a copy to fail at the selected cache boundary.
const portableCopy = `#!/bin/sh
[ "$1" = -n ] || exit 2
if [ -n "$PUNCHLIST_APT_FAIL_COPY_TO" ]; then
  case "$3" in
    */"$PUNCHLIST_APT_FAIL_COPY_TO"/)
      exit 1
      ;;
  esac
fi
exec /bin/cp "$@"
`;

/** A run of the installer: `cache` and `archives` hold package files by name; `status` is the exit code expected. */
function runInstaller(context, { stall = '', status = 1, cache, archives, failCopyTo = '', updateStatus = 0 } = {}) {
  const room = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-apt-'));
  context.after(() => fs.rmSync(room, { recursive: true, force: true }));
  const calls = path.join(room, 'calls');
  const stub = path.join(room, 'package-command.mjs');
  const bin = path.join(room, 'bin');
  const cacheDir = path.join(room, 'cache');
  const archiveDir = path.join(room, 'archives');
  fs.mkdirSync(bin);
  fs.mkdirSync(archiveDir);
  for (const [name, text] of Object.entries(archives ?? {})) fs.writeFileSync(path.join(archiveDir, name), text);
  if (cache) fs.mkdirSync(cacheDir);
  for (const [name, text] of Object.entries(cache ?? {})) fs.writeFileSync(path.join(cacheDir, name), text);
  fs.writeFileSync(calls, '');
  fs.writeFileSync(stub, packageCommand);
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'timeout'), scaledTimeout, { mode: 0o755 });
  for (const [name, real] of Object.entries(copyTools)) fs.symlinkSync(real, path.join(bin, name));
  fs.writeFileSync(path.join(bin, 'cp'), portableCopy, { mode: 0o755 });
  for (const name of ['apt-get', 'dpkg']) {
    const command = `#!/bin/sh\nexec "$PUNCHLIST_APT_NODE" "$PUNCHLIST_APT_STUB" ${name} "$@"\n`;
    fs.writeFileSync(path.join(bin, name), command, { mode: 0o755 });
  }

  const result = runSync('/bin/sh', [installer, ...packages], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: bin,
      PUNCHLIST_APT_NODE: process.execPath,
      PUNCHLIST_APT_STUB: stub,
      PUNCHLIST_APT_CALLS: calls,
      PUNCHLIST_APT_STALL: stall,
      PUNCHLIST_APT_UPDATE_STATUS: String(updateStatus),
      PUNCHLIST_APT_FAIL_COPY_TO: failCopyTo,
      PUNCHLIST_APT_ARCHIVES: archiveDir,
      PUNCHLIST_APT_CACHE_DIR: cacheDir,
      ...(cache ? { PUNCHLIST_APT_CACHE: cacheDir } : {}),
    },
  });
  assert.ifError(result.error);
  const log = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(log, /^finished /m, `The stalled command reached the end of its wait\n${log}`);
  assert.equal(result.status, status, result.stdout + result.stderr);
  const lines = log.trimEnd().split('\n');
  const seen = (what) => lines.filter((line) => line.startsWith(what)).map((line) => line.slice(what.length));
  return {
    calls: lines.filter((line) => !/^(archive at download|cache at install):/.test(line)),
    archiveAtDownload: seen('archive at download: '),
    cacheAtInstall: seen('cache at install: '),
    cached: fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).sort() : [],
    archived: fs.readdirSync(archiveDir).sort(),
    textOf: (dir, name) => fs.readFileSync(path.join(dir === 'archive' ? archiveDir : cacheDir, name), 'utf8'),
  };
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

test('puts cached packages in the archive before the download runs', (context) => {
  const run = runInstaller(context, { status: 0, cache: { 'old.deb': '' } });
  assert.deepEqual(run.archiveAtDownload, ['old.deb']);
});

test('keeps what the download fetched in the cache before the install runs', (context) => {
  const run = runInstaller(context, { status: 0, cache: { 'old.deb': '' } });
  assert.deepEqual(run.cacheAtInstall, ['fetched.deb,old.deb']);
  assert.deepEqual(run.cached, ['fetched.deb', 'old.deb']);
});

test('does not let a cached package replace one the archive already holds', (context) => {
  const run = runInstaller(context, { status: 0, cache: { 'same.deb': 'cached' }, archives: { 'same.deb': 'fresh' } });
  assert.equal(run.textOf('archive', 'same.deb'), 'fresh');
});

test('runs with no cache directory set', (context) => {
  const run = runInstaller(context, { status: 0 });
  assert.deepEqual(run.cached, []);
});

test('leaves the cache unchanged when the download is cut off', (context) => {
  const run = runInstaller(context, { stall: download, cache: { 'old.deb': '' }, archives: { 'half.deb': '' } });
  assert.deepEqual(run.cached, ['old.deb']);
});

test('retries without downloading when a cached package cannot be restored', (context) => {
  const run = runInstaller(context, { cache: { 'old.deb': '' }, failCopyTo: 'archives' });
  assert.deepEqual(run.calls, [update, recover, update, recover, update]);
  assert.deepEqual(run.archived, []);
});

test('retries without installing when a downloaded package cannot be cached', (context) => {
  const run = runInstaller(context, { cache: {}, failCopyTo: 'cache' });
  assert.deepEqual(run.calls, retried(download));
  assert.deepEqual(run.cached, []);
});

// A source the install does not need (a third-party repository on the runner image) can fail the index update with
// status 100. The install steps still fail when a package it needs cannot be fetched.
test('goes on to the download when the index update fails on a source', (context) => {
  assert.deepEqual(runCalls(context, { status: 0, updateStatus: 100 }), [update, download, install]);
});

test('still fails the try when the download fails after a failed index update', (context) => {
  assert.deepEqual(runCalls(context, { updateStatus: 100, stall: download }), [
    update, download, recover, update, download, recover, update, download,
  ]);
});
