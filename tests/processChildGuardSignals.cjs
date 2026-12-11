'use strict';

const { signals } = require('node:os').constants;
const selfPid = process.pid;
const windows = process.platform === 'win32';

function int32(value) {
  // Bitwise conversion uses ToNumber (rejecting BigInt), then ToInt32, just like Node's native sink.
  return value >> 0;
}

function isExactSelf(pid) {
  return pid > 0 && pid === selfPid;
}

function effectiveHandleSignal(signal) {
  // ProcessWrap::Kill maps unsupported signals on Windows. PID Kill does not.
  const { SIGKILL, SIGTERM, SIGINT, SIGQUIT } = signals;
  if (!windows || [0, SIGKILL, SIGTERM, SIGINT, SIGQUIT].includes(signal)) return signal;
  return SIGKILL;
}

function debugPid(value) {
  // DebugProcess expects a number and casts its integer value to pid_t or DWORD.
  if (typeof value !== 'number') throw new TypeError('_debugProcess requires a numeric PID');
  return windows ? value >>> 0 : int32(value);
}

module.exports = { int32, isExactSelf, effectiveHandleSignal, debugPid };
