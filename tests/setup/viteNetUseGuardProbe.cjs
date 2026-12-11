'use strict';

const assert = require('node:assert/strict');
const { exec, spawn } = require('node:child_process');
const { runInNewContext } = require('node:vm');
const { adaptViteNetUse } = require('./viteNetUsePreload.cjs');

const guardKey = Symbol.for('punchlist.testChildOwnership.facade');
const toolKey = Symbol.for('punchlist.windowsToolTransport');
const denied = { code: 'ERR_TEST_CHILD_OWNERSHIP' };
const guard = process[guardKey];
let delivered;
const tools = {
  viteNetUse(options, done) {
    assert.equal(options.windowsHide, true);
    done(null, 'network output');
  },
};
const code = adaptViteNetUse(`
  exec("net use", { windowsHide: true }, (error, stdout) => {
    delivered(error, stdout);
  });
  spawn('punchlist-unlisted-tool.exe', []);
`);
assert.throws(() => runInNewContext(code, {
  [toolKey]: tools,
  exec,
  spawn,
  delivered(error, stdout) {
    assert.equal(error, null);
    delivered = stdout;
  },
}), denied);
assert.equal(delivered, 'network output');
assert.match(guard.takeViolation().message, /punchlist-unlisted-tool\.exe/);
assert.throws(() => spawn('cmd.exe', ['/c', 'net use']), denied);
assert.match(guard.takeViolation().message, /cmd\.exe/);
assert.throws(() => exec('net use', { windowsHide: true }, () => {}), denied);
assert.match(guard.takeViolation().message, /cmd\.exe|\/bin\/sh/);
console.log('Vite probe routed, neighboring raw launches denied');
