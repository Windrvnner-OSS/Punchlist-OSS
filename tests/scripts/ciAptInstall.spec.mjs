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
const stage = args.slice(0, 2).join(' ');
const { PUNCHLIST_APT_CALLS, PUNCHLIST_APT_STALL } = process.env;
appendFileSync(PUNCHLIST_APT_CALLS, command + '\n');
if (stage === PUNCHLIST_APT_STALL) {
  await setTimeout(3_000);
  appendFileSync(PUNCHLIST_APT_CALLS, 'finished ' + command + '\n');
} else if (PUNCHLIST_APT_STALL === 'dpkg --configure' && stage === 'apt-get install') {
  process.exitCode = 1;
}
`;

function runInstaller(context, stall) {
  const room = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-apt-'));
  context.after(() => fs.rmSync(room, { recursive: true, force: true }));
  const calls = path.join(room, 'calls');
  const stub = path.join(room, 'package-command.mjs');
  fs.writeFileSync(calls, '');
  fs.writeFileSync(stub, packageCommand);
  fs.writeFileSync(path.join(room, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(room, 'timeout'), scaledTimeout, { mode: 0o755 });
  for (const name of ['apt-get', 'dpkg']) {
    const command = `#!/bin/sh\nexec "$PUNCHLIST_APT_NODE" "$PUNCHLIST_APT_STUB" ${name} "$@"\n`;
    fs.writeFileSync(path.join(room, name), command, { mode: 0o755 });
  }

  const result = spawnSync('/bin/sh', [installer, ...packages], {
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
    env: {
      PATH: room,
      PUNCHLIST_APT_NODE: process.execPath,
      PUNCHLIST_APT_STUB: stub,
      PUNCHLIST_APT_CALLS: calls,
      PUNCHLIST_APT_STALL: stall,
    },
  });
  assert.ifError(result.error);
  const log = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(log, /^finished /m, `The stalled command reached the end of its wait\n${log}`);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return log.trimEnd().split('\n');
}

test('cuts off apt-get update when it ignores SIGTERM', (context) => {
  assert.deepEqual(runInstaller(context, 'apt-get update'), [update, recover, update, recover, update]);
});

test('cuts off apt-get install when it ignores SIGTERM', (context) => {
  assert.deepEqual(runInstaller(context, 'apt-get install'), [
    update, install, recover, update, install, recover, update, install,
  ]);
});

test('cuts off dpkg recovery when it ignores SIGTERM', (context) => {
  assert.deepEqual(runInstaller(context, 'dpkg --configure'), [
    update, install, recover, update, install, recover, update, install,
  ]);
});
